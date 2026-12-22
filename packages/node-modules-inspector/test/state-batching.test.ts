import type { NpmMeta, NpmMetaLatest, PackageNode } from 'node-modules-tools'
import type { NodeModulesInspectorPayload } from '#shared/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { watch } from 'vue'
import { backend } from '../src/app/backends'

// Load filters before data to match app startup order (filters.ts reads rawPayload at module load).
await import('../src/app/state/filters')
const { fetchData, rawNpmMeta, rawNpmMetaLatest, rawPayload } = await import('../src/app/state/data')
const { getNpmMetaLatest, payloads } = await import('../src/app/state/payload')

function makeNode(spec: string, name: string, version: string, overrides: Partial<PackageNode> = {}): PackageNode {
  return {
    name,
    version,
    spec,
    filepath: `/fake/${spec}`,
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
      packageJson: {},
    },
    ...overrides,
  } as PackageNode
}

afterEach(() => {
  rawPayload.value = null
  rawNpmMeta.value = new Map()
  rawNpmMetaLatest.value = new Map()
  backend.value = undefined
})

describe('state/data reactive batching & deduplication', () => {
  it('triggers rawNpmMeta and rawNpmMetaLatest once per batch and deduplicates npmMetaLatestNames', async () => {
    const packages = new Map<string, PackageNode>([
      [
        'foo@1.0.0',
        makeNode('foo@1.0.0', 'foo', '1.0.0'),
      ],
      [
        'foo@2.0.0',
        makeNode('foo@2.0.0', 'foo', '2.0.0'),
      ],
      [
        'bar@1.0.0',
        makeNode('bar@1.0.0', 'bar', '1.0.0'),
      ],
      [
        'ws@1.0.0',
        makeNode('ws@1.0.0', 'ws', '1.0.0', { workspace: true }),
      ],
    ])
    const payload = {
      root: '/fake',
      packageManager: 'pnpm',
      packageManagerVersion: '10.0.0',
      packages,
    } as unknown as NodeModulesInspectorPayload

    const receivedLatestNames: string[][] = []
    const metaResult = new Map<string, NpmMeta | null>([
      [
        'foo@1.0.0',
        { publishedAt: 1000 },
      ],
      [
        'foo@2.0.0',
        { publishedAt: 2000 },
      ],
      [
        'bar@1.0.0',
        { publishedAt: 3000 },
      ],
    ])
    const latestResult = new Map<string, NpmMetaLatest | null>([
      [
        'foo',
        {
          version: '2.0.0',
          publishedAt: 2000,
          fetechedAt: 5000,
          vaildUntil: Date.now() + 10_000,
        },
      ],
      [
        'bar',
        {
          version: '1.0.0',
          publishedAt: 3000,
          fetechedAt: 5000,
          vaildUntil: Date.now() + 10_000,
        },
      ],
    ])

    backend.value = {
      name: 'test',
      connectionError: { value: undefined },
      functions: {
        getPayload: vi.fn(async () => payload),
        getPackagesNpmMeta: vi.fn(async () => metaResult),
        getPackagesNpmMetaLatest: vi.fn(async (names: string[]) => {
          receivedLatestNames.push(names)
          return latestResult
        }),
      },
    } as any

    let metaTriggers = 0
    let latestTriggers = 0
    const stopMeta = watch(rawNpmMeta, () => {
      metaTriggers++
    }, { flush: 'sync' })
    const stopLatest = watch(rawNpmMetaLatest, () => {
      latestTriggers++
    }, { flush: 'sync' })

    try {
      await fetchData()
    }
    finally {
      stopMeta()
      stopLatest()
    }

    expect(metaTriggers).toBe(1)
    expect(latestTriggers).toBe(1)
    expect(receivedLatestNames).toEqual([
      ['foo', 'bar'],
    ])
    expect(rawNpmMeta.value.size).toBe(3)
    expect(rawNpmMetaLatest.value.size).toBe(2)
  })
})

describe('state/payload Set caches & getNpmMetaLatest', () => {
  it('memoizes flatDependenciesSet and flatDependentsSet and invalidates synchronously on payload change', () => {
    const a = makeNode('a@1.0.0', 'a', '1.0.0', {
      flatDependencies: new Set(['b@1.0.0']),
    })
    const b = makeNode('b@1.0.0', 'b', '1.0.0', {
      flatDependents: new Set(['a@1.0.0']),
    })
    rawPayload.value = {
      root: '/fake',
      packages: new Map([
        ['a@1.0.0', a],
        ['b@1.0.0', b],
      ]),
    } as unknown as NodeModulesInspectorPayload

    const deps1 = payloads.available.flatDependenciesSet(a)
    expect(deps1.has(b)).toBe(true)
    expect(deps1.has(a)).toBe(false)
    expect(payloads.available.flatDependenciesSet(a)).toBe(deps1)
    expect(payloads.available.flatDependentsSet(b).has(a)).toBe(true)

    // Replace payload without b — cache must invalidate immediately
    const a2 = makeNode('a@1.0.0', 'a', '1.0.0', {
      flatDependencies: new Set(['b@1.0.0']),
    })
    rawPayload.value = {
      root: '/fake',
      packages: new Map([
        ['a@1.0.0', a2],
      ]),
    } as unknown as NodeModulesInspectorPayload

    const deps2 = payloads.available.flatDependenciesSet(a2)
    expect(deps2).not.toBe(deps1)
    expect(deps2.size).toBe(0)
  })

  it('picks the fresher NpmMetaLatest between resolved and fetched entries', () => {
    const older: NpmMetaLatest = {
      version: '1.0.0',
      publishedAt: 100,
      fetechedAt: 1000,
      vaildUntil: 9999,
    }
    const newer: NpmMetaLatest = {
      version: '2.0.0',
      publishedAt: 200,
      fetechedAt: 2000,
      vaildUntil: 9999,
    }
    const pkg = makeNode('x@1.0.0', 'x', '1.0.0', {
      resolved: { module: 'esm', packageJson: {}, npmMetaLatest: older },
    })
    rawPayload.value = {
      root: '/fake',
      packages: new Map([
        ['x@1.0.0', pkg],
      ]),
    } as unknown as NodeModulesInspectorPayload

    expect(getNpmMetaLatest(pkg)).toBe(older)

    rawNpmMetaLatest.value = new Map([
      ['x', newer],
    ])
    expect(getNpmMetaLatest(pkg)).toBe(newer)
  })
})
