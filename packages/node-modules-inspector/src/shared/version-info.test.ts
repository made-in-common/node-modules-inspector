import type { NpmMeta } from 'node-modules-tools'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStorage } from 'unstorage'
import driverFs from 'unstorage/drivers/fs-lite'
import { afterEach, describe, expect, it, vi } from 'vitest'

const { getLatestVersionBatchMock, getLatestVersionMock } = vi.hoisted(() => ({
  getLatestVersionBatchMock: vi.fn(),
  getLatestVersionMock: vi.fn(),
}))

vi.mock('fast-npm-meta', () => ({
  getLatestVersionBatch: getLatestVersionBatchMock,
  getLatestVersion: getLatestVersionMock,
}))

// Import after mock registration
const { getPackagesNpmMeta } = await import('./version-info')

describe('getPackagesNpmMeta', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    vi.restoreAllMocks()
    getLatestVersionBatchMock.mockReset()
    getLatestVersionMock.mockReset()
    while (tempDirs.length) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('hits fs-lite cache for scoped packages on repeat runs with zero network fetches', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nmi-version-info-'))
    tempDirs.push(dir)
    const storageNpmMeta = createStorage<NpmMeta>({
      driver: driverFs({ base: dir }),
    })

    const specs = ['@types/node@22.0.0', '@vue/reactivity@3.5.0', 'lodash@4.17.21']

    getLatestVersionBatchMock.mockImplementation(async (queue: string[]) =>
      queue.map((spec) => {
        const idx = spec.indexOf('@', 1)
        return {
          name: spec.slice(0, idx),
          version: spec.slice(idx + 1),
          publishedAt: '2025-01-01T00:00:00.000Z',
          provenance: true,
        }
      }),
    )

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({
        '@vue/reactivity': [
          {
            id: '1',
            url: 'https://github.com/advisories/GHSA-vue',
            title: 'Test advisory',
            severity: 'moderate',
            vulnerable_versions: '<3.6.0',
            cwe: [],
            cvss: {},
          },
        ],
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )

    // Cold run: fetches metadata and vulnerabilities once
    const first = await getPackagesNpmMeta(specs, { storageNpmMeta })
    expect(getLatestVersionBatchMock).toHaveBeenCalledTimes(1)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(first.size).toBe(3)
    expect(first.get('@vue/reactivity@3.5.0')?.vulnerability?.title).toBe('Test advisory')
    expect(first.get('@types/node@22.0.0')?.supplyChainScore).toBe(1)

    // Verify fs-lite actually normalized scoped keys with `:`
    const rawKeys = await storageNpmMeta.keys()
    expect(rawKeys).toContain('@types:node@22.0.0')
    expect(rawKeys).toContain('@vue:reactivity@3.5.0')

    // supplyChainScore must not be persisted to storage
    const storedMeta = await storageNpmMeta.getItem('@types/node@22.0.0')
    expect(storedMeta?.supplyChainScore).toBeUndefined()

    // Warm run: 100% cache hit for scoped & unscoped packages (0 metadata & 0 vulnerability fetches)
    getLatestVersionBatchMock.mockClear()
    fetchSpy.mockClear()

    const second = await getPackagesNpmMeta(specs, { storageNpmMeta })
    expect(getLatestVersionBatchMock).not.toHaveBeenCalled()
    expect(getLatestVersionMock).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(second.size).toBe(3)
    expect(second.get('@types/node@22.0.0')?.publishedAt).toBe(new Date('2025-01-01T00:00:00.000Z').getTime())
    expect(second.get('@vue/reactivity@3.5.0')?.vulnerability?.title).toBe('Test advisory')
  })

  it('does not repeat HTTP requests when storage.setItem rejects', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nmi-version-info-err-'))
    tempDirs.push(dir)
    const storageNpmMeta = createStorage<NpmMeta>({
      driver: driverFs({ base: dir }),
    })

    storageNpmMeta.setItem = (async () => {
      throw new Error('QuotaExceededError')
    }) as typeof storageNpmMeta.setItem

    getLatestVersionBatchMock.mockResolvedValue([
      { name: 'lodash', version: '4.17.21', publishedAt: '2025-01-01T00:00:00.000Z' },
    ])
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )

    const result = await getPackagesNpmMeta(['lodash@4.17.21'], { storageNpmMeta })

    expect(getLatestVersionBatchMock).toHaveBeenCalledTimes(1)
    expect(getLatestVersionMock).not.toHaveBeenCalled()
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(result.get('lodash@4.17.21')?.publishedAt).toBe(new Date('2025-01-01T00:00:00.000Z').getTime())
  })
})
