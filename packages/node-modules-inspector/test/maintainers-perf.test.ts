import type { PackageNode, PublintMessage } from 'node-modules-tools'
import { isGreaterThanRange, isStable, satisfies } from 'verkit'
import { describe, expect, it } from 'vitest'
import { computeMaintainerActions } from '../src/shared/reports/maintainers'
import { compareSemver } from '../src/shared/semver'

interface PkgInput {
  name: string
  version: string
  depth?: number
  repoUrl?: string
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  publint?: PublintMessage[]
}

function makePkg(input: PkgInput): PackageNode {
  return {
    name: input.name,
    version: input.version,
    spec: `${input.name}@${input.version}`,
    depth: input.depth ?? 1,
    resolved: {
      packageJson: {
        dependencies: input.dependencies,
        peerDependencies: input.peerDependencies,
      },
      repository: input.repoUrl
        ? { url: input.repoUrl }
        : undefined,
      publint: input.publint,
    },
  } as unknown as PackageNode
}

function buildVersions(packages: PackageNode[]): Map<string, PackageNode[]> {
  const map = new Map<string, PackageNode[]>()
  for (const p of packages) {
    let bucket = map.get(p.name)
    if (!bucket) {
      bucket = []
      map.set(p.name, bucket)
    }
    bucket.push(p)
  }
  return map
}

/**
 * Unoptimized two-pass reference oracle mirroring the original implementation,
 * used to verify byte-for-byte parity on complex ranges and synthetic graphs.
 */
function referenceComputeMaintainerActions(
  packages: PackageNode[],
  versions: Map<string, PackageNode[]>,
  catalogs?: Record<string, Record<string, string>>,
) {
  const NON_SEMVER = [
    'workspace:',
    'link:',
    'file:',
    'npm:',
    'git+',
    'git:',
    'http:',
    'https:',
    'github:',
  ]
  const resolveRange = (range: string, depName: string) => {
    if (!range.startsWith('catalog:'))
      return range
    if (!catalogs)
      return undefined
    return catalogs[range.slice('catalog:'.length) || 'default']?.[depName]
  }
  const isPlain = (r: string | undefined): r is string =>
    !!r && r !== '*' && r !== 'latest' && r !== 'x' && !NON_SEMVER.some(p => r.startsWith(p))
  const safeSat = (v: string, r: string) => {
    try {
      return satisfies(v, r)
    }
    catch {
      return null
    }
  }
  const safeGtr = (v: string, r: string) => {
    try {
      return isGreaterThanRange(v, r)
    }
    catch {
      return null
    }
  }

  const stats = new Map<string, {
    highestVersion: string
    highestPkg: PackageNode
    versions: string[]
    migrated: number
    behind: number
  } | null>()

  const getStats = (depName: string) => {
    if (stats.has(depName))
      return stats.get(depName)!
    const installed = versions.get(depName)
    if (!installed?.length) {
      stats.set(depName, null)
      return null
    }
    const sortedAll = installed.slice().sort((a, b) => compareSemver(a.version, b.version))
    const stable = sortedAll.filter(p => isStable(p.version))
    if (!stable.length) {
      stats.set(depName, null)
      return null
    }
    const highestPkg = stable.at(-1)!
    const entry = {
      highestVersion: highestPkg.version,
      highestPkg,
      versions: sortedAll.map(p => p.version),
      migrated: 0,
      behind: 0,
    }
    stats.set(depName, entry)
    return entry
  }

  for (const consumer of packages) {
    const pj = consumer.resolved.packageJson
    for (const block of [pj.peerDependencies, pj.dependencies]) {
      if (!block)
        continue
      for (const [depName, rawRange] of Object.entries(block)) {
        const range = resolveRange(rawRange, depName)
        if (!isPlain(range))
          continue
        const entry = getStats(depName)
        if (!entry)
          continue
        if (safeSat(entry.highestVersion, range))
          entry.migrated++
        else if (safeGtr(entry.highestVersion, range))
          entry.behind++
      }
    }
  }

  const items: any[] = []
  for (const consumer of packages) {
    const pj = consumer.resolved.packageJson
    for (const [block, depType] of [
      [pj.peerDependencies, 'peer'],
      [pj.dependencies, 'prod'],
    ] as const) {
      if (!block)
        continue
      for (const [depName, rawRange] of Object.entries(block)) {
        const declaredRange = resolveRange(rawRange, depName)
        if (!isPlain(declaredRange))
          continue
        const entry = stats.get(depName)
        if (!entry)
          continue
        if (safeGtr(entry.highestVersion, declaredRange) !== true)
          continue
        const consumerRepo = consumer.resolved.repository?.url
        const depRepo = entry.highestPkg.resolved.repository?.url
        if (consumerRepo && depRepo && consumerRepo === depRepo)
          continue
        const total = entry.migrated + entry.behind
        items.push({
          kind: 'dep-upgrade',
          consumer,
          depName,
          depType,
          declaredRange,
          rawRange: rawRange === declaredRange
            ? undefined
            : rawRange,
          catalogName: rawRange.startsWith('catalog:')
            ? (rawRange.slice('catalog:'.length) || 'default')
            : undefined,
          installedHighestVersion: entry.highestVersion,
          installedHighest: entry.highestPkg,
          installedVersions: entry.versions,
          migratedCount: entry.migrated,
          totalCount: total,
          migrationRatio: total
            ? entry.migrated / total
            : 0,
          depth: consumer.depth,
          key: `${consumer.spec}::${depType}::${depName}`,
        })
      }
    }
  }

  for (const consumer of packages) {
    const messages = consumer.resolved.publint
    if (!messages?.length)
      continue
    const counts = { error: 0, warning: 0, suggestion: 0 }
    for (const m of messages)
      counts[m.type]++
    items.push({
      kind: 'publint',
      consumer,
      depth: consumer.depth,
      key: `${consumer.spec}::publint`,
      messages,
      counts,
    })
  }

  return items
}

describe('computeMaintainerActions parity & optimization', () => {
  it('matches reference oracle across caret, tilde, exact, 0.x, compound, catalog, and monorepo-sibling cases', () => {
    const deps: PackageNode[] = [
      makePkg({ name: 'zero-zero', version: '0.0.1' }),
      makePkg({ name: 'zero-zero', version: '0.0.2' }),
      makePkg({ name: 'zero-minor', version: '0.2.0' }),
      makePkg({ name: 'zero-minor', version: '0.3.1' }),
      makePkg({ name: 'major-dep', version: '1.2.3' }),
      makePkg({ name: 'major-dep', version: '2.4.0' }),
      makePkg({ name: 'major-dep', version: '3.0.0-alpha.1' }),
      makePkg({ name: 'mono-dep', version: '2.0.0', repoUrl: 'https://github.com/org/mono' }),
      makePkg({ name: 'single-dep', version: '4.1.0' }),
    ]

    const consumers: PackageNode[] = [
      // Exercises ^0.0.x, ~0.0.x, exact, ^0.x.y, ~0.x.y, ^M.m.p, ~M.m.p, compound ||, >=, ahead, invalid, non-semver
      makePkg({
        name: 'consumer-a',
        version: '1.0.0',
        depth: 1,
        peerDependencies: {
          'major-dep': '^1.0.0',
          'zero-minor': '^0.2.0',
          'single-dep': '>=3.0.0 <4.0.0',
        },
        dependencies: {
          'zero-zero': '^0.0.1',
          'zero-minor': '~0.2.0',
          'major-dep': '1.2.3',
          'mono-dep': '^1.0.0',
          'single-dep': 'catalog:',
        },
        publint: [
          {
            type: 'warning',
            code: 'W1',
            message: 'warn',
            args: {},
          } as unknown as PublintMessage,
        ],
      }),
      // Monorepo sibling shares repoUrl with mono-dep: still counted in behind/totalCount, skipped from items
      makePkg({
        name: 'consumer-sibling',
        version: '1.0.0',
        depth: 2,
        repoUrl: 'https://github.com/org/mono',
        dependencies: {
          'mono-dep': '^1.0.0',
          'major-dep': '^2.0.0',
          'zero-zero': '0.0.2',
          'zero-minor': '^0.3.0',
          'single-dep': '^5.0.0', // ahead of highest stable -> ignored
        },
      }),
      // Non-semver prefixes & compound ranges & wildcards
      makePkg({
        name: 'consumer-complex',
        version: '1.0.0',
        depth: 1,
        dependencies: {
          'major-dep': '^1.0.0 || ^2.0.0',
          'zero-zero': '~0.0.1',
          'zero-minor': '0.2.0',
          'single-dep': 'workspace:*',
          'mono-dep': '*',
        },
        peerDependencies: {
          'major-dep': '1.x',
          'zero-zero': '0.0.0',
          'single-dep': 'catalog:named',
        },
      }),
    ]

    const all = [
      ...consumers,
      ...deps,
    ]
    const versions = buildVersions(all)
    const catalogs = {
      default: { 'single-dep': '^3.0.0' },
      named: { 'single-dep': '~4.0.0' },
    }

    const expected = referenceComputeMaintainerActions(all, versions, catalogs)
    const actual = computeMaintainerActions({ packages: all, versions, catalogs })

    expect(actual).toEqual(expected)
    // Verify monorepo sibling counted toward mono-dep behind count (2 behind: consumer-a + consumer-sibling)
    const monoUpgrade = actual.find(i => i.kind === 'dep-upgrade' && i.depName === 'mono-dep')
    expect(monoUpgrade).toBeDefined()
    if (monoUpgrade?.kind === 'dep-upgrade') {
      expect(monoUpgrade.totalCount).toBe(2)
      expect(monoUpgrade.migratedCount).toBe(0)
    }
  })

  it('produces identical output and is faster than the unoptimized two-pass oracle on a large synthetic graph', () => {
    const depCount = 80
    const consumerCount = 400
    const deps: PackageNode[] = []
    for (let i = 0; i < depCount; i++) {
      deps.push(makePkg({ name: `dep-${i}`, version: '1.2.0' }))
      if (i % 3 === 0)
        deps.push(makePkg({ name: `dep-${i}`, version: '2.5.0' }))
      if (i % 5 === 0)
        deps.push(makePkg({ name: `dep-${i}`, version: '0.4.2' }))
    }

    const rangePool = [
      '^1.0.0',
      '^1.2.0',
      '~1.2.0',
      '^2.0.0',
      '1.2.0',
      '>=1.0.0 <2.0.0',
      '^0.3.0',
      '^1.0.0 || ^2.0.0',
    ]
    const consumers: PackageNode[] = []
    for (let i = 0; i < consumerCount; i++) {
      const dependencies: Record<string, string> = {}
      const peerDependencies: Record<string, string> = {}
      for (let j = 0; j < 6; j++) {
        const depIdx = (i * 7 + j * 13) % depCount
        dependencies[`dep-${depIdx}`] = rangePool[(i + j) % rangePool.length]!
      }
      peerDependencies[`dep-${i % depCount}`] = rangePool[i % rangePool.length]!
      consumers.push(makePkg({
        name: `pkg-${i}`,
        version: '1.0.0',
        depth: (i % 4) + 1,
        dependencies,
        peerDependencies,
      }))
    }

    const all = [
      ...consumers,
      ...deps,
    ]
    const versions = buildVersions(all)

    const expected = referenceComputeMaintainerActions(all, versions)
    const actual = computeMaintainerActions({ packages: all, versions })
    expect(actual).toEqual(expected)
    expect(actual.length).toBeGreaterThan(0)

    // Measure warm median over 5 iterations to avoid CI jitter while verifying real speedup
    const runTimes = (fn: () => unknown) => {
      const times: number[] = []
      for (let i = 0; i < 5; i++) {
        const t0 = performance.now()
        fn()
        times.push(performance.now() - t0)
      }
      times.sort((a, b) => a - b)
      return times[2]!
    }

    const refMs = runTimes(() => referenceComputeMaintainerActions(all, versions))
    const optMs = runTimes(() => computeMaintainerActions({ packages: all, versions }))
    expect(optMs).toBeLessThan(refMs)
  })
})
