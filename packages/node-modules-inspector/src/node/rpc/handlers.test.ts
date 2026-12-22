import type { NpmMeta, NpmMetaLatest, PackageNode } from 'node-modules-tools'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStorage } from 'unstorage'
import driverFs from 'unstorage/drivers/fs-lite'
import driverMemory from 'unstorage/drivers/memory'
import { afterEach, describe, expect, it, vi } from 'vitest'

const { listPackageDependenciesMock, getPackagesNpmMetaMock, getPackagesNpmMetaLatestMock } = vi.hoisted(() => ({
  listPackageDependenciesMock: vi.fn(),
  getPackagesNpmMetaMock: vi.fn(),
  getPackagesNpmMetaLatestMock: vi.fn(),
}))

vi.mock('node-modules-tools', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node-modules-tools')>()
  return {
    ...actual,
    listPackageDependencies: listPackageDependenciesMock,
  }
})

vi.mock('unconfig', () => ({
  loadConfig: vi.fn(async () => ({
    config: { fetchNpmMeta: true, publint: false },
    sources: [],
  })),
}))

vi.mock('../../shared/version-info', () => ({
  getPackagesNpmMeta: getPackagesNpmMetaMock,
  getPackagesNpmMetaLatest: getPackagesNpmMetaLatestMock,
}))

const { createInspectorRpcHandlers } = await import('./handlers')

function createMockPackages(specs: string[]): Map<string, PackageNode> {
  const map = new Map<string, PackageNode>()
  for (const spec of specs) {
    const idx = spec.indexOf('@', 1)
    const name = spec.slice(0, idx)
    const version = spec.slice(idx + 1)
    map.set(spec, {
      name,
      version,
      spec,
      filepath: `/tmp/${spec}`,
      dependencies: new Set(),
      dependents: new Set(),
      depth: 1,
      shallowestDependent: undefined,
      flatDependencies: new Set(),
      flatDependents: new Set(),
      clusters: new Set(),
      flatClusters: new Set(),
      resolved: {
        module: 'esm',
        packageJson: { name, version },
      },
    })
  }
  return map
}

describe('createInspectorRpcHandlers batched cache & options', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    vi.restoreAllMocks()
    listPackageDependenciesMock.mockReset()
    getPackagesNpmMetaMock.mockReset()
    getPackagesNpmMetaLatestMock.mockReset()
    while (tempDirs.length) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('migrates legacy per-file fs-lite entries into single JSON index and avoids per-package reads on warm run', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nmi-handlers-'))
    tempDirs.push(dir)
    const metaDir = join(dir, 'npm-meta')
    const latestDir = join(dir, 'npm-meta-latest')

    const storageNpmMeta = createStorage<NpmMeta>({
      driver: driverFs({ base: metaDir }),
    })
    const storageNpmMetaLatest = createStorage<NpmMetaLatest>({
      driver: driverFs({ base: latestDir }),
    })

    const specs = ['@types/node@22.0.0', 'lodash@4.17.21', 'pathe@2.0.0']
    const future = Date.now() + 86400_000
    for (const spec of specs) {
      const name = spec.slice(0, spec.indexOf('@', 1))
      await storageNpmMeta.setItem(spec, { publishedAt: 1700000000000, provenance: true })
      await storageNpmMetaLatest.setItem(name, {
        publishedAt: 1700000000000,
        version: '99.0.0',
        fetechedAt: Date.now(),
        vaildUntil: future,
      })
    }

    listPackageDependenciesMock.mockImplementation(async () => ({
      root: dir,
      packageManager: 'pnpm',
      packages: createMockPackages(specs),
    }))

    // First run migrates legacy entries to __cache-index__.json
    const handlers1 = createInspectorRpcHandlers({
      cwd: dir,
      mode: 'dev',
      quiet: true,
      storageNpmMeta,
      storageNpmMetaLatest,
    })
    const payload1 = await handlers1.getPayload()
    expect(payload1.packages.get('@types/node@22.0.0')?.resolved.npmMeta?.publishedAt).toBe(1700000000000)
    expect(payload1.packages.get('@types/node@22.0.0')?.resolved.npmMeta?.supplyChainScore).toBe(1)
    expect(payload1.packages.get('@types/node@22.0.0')?.resolved.npmMetaLatest?.version).toBe('99.0.0')

    // Second run with a fresh handler instance reads ONLY the single index entry per storage (1 getItem each, not N)
    const metaGetSpy = vi.spyOn(storageNpmMeta, 'getItem')
    const latestGetSpy = vi.spyOn(storageNpmMetaLatest, 'getItem')

    const handlers2 = createInspectorRpcHandlers({
      cwd: dir,
      mode: 'dev',
      quiet: true,
      storageNpmMeta,
      storageNpmMetaLatest,
    })
    const payload2 = await handlers2.getPayload()

    expect(metaGetSpy).toHaveBeenCalledTimes(1)
    expect(latestGetSpy).toHaveBeenCalledTimes(1)
    expect(payload2.packages.get('lodash@4.17.21')?.resolved.npmMeta?.publishedAt).toBe(1700000000000)
    expect(payload2.packages.get('@types/node@22.0.0')?.resolved.npmMetaLatest?.version).toBe('99.0.0')
  })

  it('handles corrupt index JSON gracefully without crashing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nmi-corrupt-'))
    tempDirs.push(dir)
    const metaDir = join(dir, 'npm-meta')
    const latestDir = join(dir, 'npm-meta-latest')

    const storageNpmMeta = createStorage<NpmMeta>({
      driver: driverFs({ base: metaDir }),
    })
    const storageNpmMetaLatest = createStorage<NpmMetaLatest>({
      driver: driverFs({ base: latestDir }),
    })

    // Create directory & write corrupt JSON directly into index file
    await storageNpmMeta.setItem('__placeholder__', { publishedAt: 1 })
    await storageNpmMeta.removeItem('__placeholder__')
    writeFileSync(join(metaDir, '__cache-index__.json'), '{not valid json!!!', 'utf-8')

    listPackageDependenciesMock.mockResolvedValue({
      root: dir,
      packageManager: 'pnpm',
      packages: createMockPackages(['lodash@4.17.21']),
    })

    const handlers = createInspectorRpcHandlers({
      cwd: dir,
      mode: 'dev',
      quiet: true,
      storageNpmMeta,
      storageNpmMetaLatest,
    })

    const payload = await handlers.getPayload()
    expect(payload.packages.get('lodash@4.17.21')?.resolved.npmMeta).toBeUndefined()
  })

  it('respects fetchNpmMeta and fetchNpmMetaLatest narrowing flags in build mode', async () => {
    const storageNpmMeta = createStorage<NpmMeta>({
      driver: driverMemory(),
    })
    const storageNpmMetaLatest = createStorage<NpmMetaLatest>({
      driver: driverMemory(),
    })

    listPackageDependenciesMock.mockResolvedValue({
      root: '/tmp',
      packageManager: 'pnpm',
      packages: createMockPackages(['lodash@4.17.21']),
    })
    getPackagesNpmMetaMock.mockResolvedValue(new Map())
    getPackagesNpmMetaLatestMock.mockResolvedValue(new Map())

    const handlers = createInspectorRpcHandlers({
      cwd: '/tmp',
      mode: 'build',
      fetchNpmMeta: false,
      fetchNpmMetaLatest: true,
      publint: false,
      quiet: true,
      storageNpmMeta,
      storageNpmMetaLatest,
    })

    await handlers.getPayload()

    expect(getPackagesNpmMetaMock).not.toHaveBeenCalled()
    expect(getPackagesNpmMetaLatestMock).toHaveBeenCalledTimes(1)
  })

  it('waits for pending flush, restores dirty keys on write failure, and preserves other instances keys on flush', async () => {
    const storageNpmMeta = createStorage<NpmMeta>({
      driver: driverMemory(),
    })
    const storageNpmMetaLatest = createStorage<NpmMetaLatest>({
      driver: driverMemory(),
    })

    // Seed initial index with one entry
    await storageNpmMeta.setItem('__cache-index__.json', {
      'existing@1.0.0': { publishedAt: 1000 },
    } as unknown as NpmMeta)

    // Handler 1 & Handler 2 both load the initial index
    const handlers1 = createInspectorRpcHandlers({
      cwd: '/tmp',
      mode: 'dev',
      quiet: true,
      storageNpmMeta,
      storageNpmMetaLatest,
    })
    const handlers2 = createInspectorRpcHandlers({
      cwd: '/tmp',
      mode: 'dev',
      quiet: true,
      storageNpmMeta,
      storageNpmMetaLatest,
    })

    // First write fails transiently; second succeeds
    const origSetItem = storageNpmMeta.setItem.bind(storageNpmMeta)
    let releaseSlowWrite!: () => void
    let setCalls = 0
    storageNpmMeta.setItem = (async (key: string, value: NpmMeta) => {
      setCalls++
      if (setCalls === 1)
        throw new Error('EACCES')
      if (setCalls === 2) {
        await new Promise<void>((resolve) => {
          releaseSlowWrite = resolve
        })
      }
      await origSetItem(key, value)
    }) as typeof storageNpmMeta.setItem

    getPackagesNpmMetaMock.mockImplementationOnce(async (_specs: string[], opts: { storageNpmMeta: typeof storageNpmMeta }) => {
      await opts.storageNpmMeta.setItem('from-h1@1.0.0', { publishedAt: 2000 })
      return new Map()
    })
    // First call triggers failing write (setCalls === 1); dirtyKeys must be restored
    await handlers1.getPackagesNpmMeta(['from-h1@1.0.0'])
    const afterFailedWrite = await storageNpmMeta.getItem('__cache-index__.json') as unknown as Record<string, NpmMeta>
    expect(afterFailedWrite['from-h1@1.0.0']).toBeUndefined()

    // Second call with NO new mutation still retries the failed write (setCalls === 2, slow)
    // and a concurrent clean flush must wait for setCalls === 2 to complete before resolving
    getPackagesNpmMetaMock.mockImplementation(async () => new Map())
    const flushA = handlers1.getPackagesNpmMeta([])
    await new Promise(resolve => setTimeout(resolve, 10))
    let flushBResolved = false
    const flushB = handlers1.getPackagesNpmMeta([]).then(() => {
      flushBResolved = true
    })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(flushBResolved).toBe(false)

    releaseSlowWrite()
    await Promise.all([flushA, flushB])
    expect(flushBResolved).toBe(true)

    // Handler 2 (which never saw 'from-h1@1.0.0') adds 'from-h2@1.0.0' and flushes;
    // read-merge-write must preserve 'from-h1@1.0.0'
    getPackagesNpmMetaMock.mockImplementationOnce(async (_specs: string[], opts: { storageNpmMeta: typeof storageNpmMeta }) => {
      await opts.storageNpmMeta.setItem('from-h2@1.0.0', { publishedAt: 3000 })
      return new Map()
    })
    await handlers2.getPackagesNpmMeta(['from-h2@1.0.0'])

    const finalIndex = await storageNpmMeta.getItem('__cache-index__.json') as unknown as Record<string, NpmMeta>
    expect(finalIndex['existing@1.0.0']?.publishedAt).toBe(1000)
    expect(finalIndex['from-h1@1.0.0']?.publishedAt).toBe(2000)
    expect(finalIndex['from-h2@1.0.0']?.publishedAt).toBe(3000)
  })
})
