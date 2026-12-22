import type { ListPackageDependenciesRawResult, PackageNodeRaw } from '../src/types'
import { describe, expect, it } from 'vitest'
import { populateRawResult } from '../src/graph'

function makeNode(
  spec: string,
  opts: {
    dependencies?: string[]
    peerDependencies?: string[]
    clusters?: string[]
    workspace?: boolean
  } = {},
): PackageNodeRaw {
  const atIdx = spec.lastIndexOf('@')
  const name = atIdx > 0
    ? spec.slice(0, atIdx)
    : spec
  const version = atIdx > 0
    ? spec.slice(atIdx + 1)
    : '1.0.0'
  return {
    name,
    version,
    spec,
    filepath: `/fake/${spec}`,
    dependencies: new Set(opts.dependencies ?? []),
    peerDependencies: opts.peerDependencies
      ? new Set(opts.peerDependencies)
      : undefined,
    clusters: new Set(opts.clusters ?? []),
    workspace: opts.workspace,
  }
}

function makeRaw(nodes: PackageNodeRaw[]): ListPackageDependenciesRawResult {
  const packages = new Map<string, PackageNodeRaw>()
  for (const node of nodes)
    packages.set(node.spec, node)
  return {
    root: '/fake',
    packageManager: 'pnpm',
    packages,
  }
}

function sorted(set: Set<string> | undefined): string[] {
  return set
    ? [...set].sort()
    : []
}

describe('populateRawResult', () => {
  it('computes diamond graph depths and multiple shallowestDependents independent of insertion order', () => {
    // Deliberately insert deep/leaf nodes BEFORE workspace root to verify order independence
    const raw = makeRaw([
      makeNode('leaf@1.0.0'),
      makeNode('mid@1.0.0', {
        dependencies: ['leaf@1.0.0'],
      }),
      makeNode('a@1.0.0', {
        dependencies: ['leaf@1.0.0', 'mid@1.0.0'],
        clusters: ['dep:prod'],
      }),
      makeNode('b@1.0.0', {
        dependencies: ['leaf@1.0.0'],
        clusters: ['dep:dev'],
      }),
      makeNode('root@0.0.0', {
        dependencies: ['a@1.0.0', 'b@1.0.0'],
        workspace: true,
      }),
    ])

    const res = populateRawResult(raw)
    const root = res.packages.get('root@0.0.0')!
    const a = res.packages.get('a@1.0.0')!
    const b = res.packages.get('b@1.0.0')!
    const mid = res.packages.get('mid@1.0.0')!
    const leaf = res.packages.get('leaf@1.0.0')!

    expect(root.depth).toBe(0)
    expect(a.depth).toBe(1)
    expect(b.depth).toBe(1)
    expect(mid.depth).toBe(2)
    expect(leaf.depth).toBe(2)

    expect(sorted(leaf.shallowestDependent)).toEqual(['a@1.0.0', 'b@1.0.0'])
    expect(sorted(leaf.dependents)).toEqual(['a@1.0.0', 'b@1.0.0', 'mid@1.0.0'])
    expect(sorted(leaf.flatDependents)).toEqual([
      'a@1.0.0',
      'b@1.0.0',
      'mid@1.0.0',
      'root@0.0.0',
    ])
    expect(sorted(root.flatDependencies)).toEqual([
      'a@1.0.0',
      'b@1.0.0',
      'leaf@1.0.0',
      'mid@1.0.0',
    ])
    expect(sorted(leaf.flatClusters)).toEqual(['dep:dev', 'dep:prod'])
  })

  it('handles 3-node cycles and self-loops without infinite recursion', () => {
    const raw = makeRaw([
      makeNode('root@0.0.0', {
        dependencies: ['a@1.0.0', 'self@1.0.0'],
        workspace: true,
      }),
      makeNode('a@1.0.0', {
        dependencies: ['b@1.0.0'],
        clusters: ['dep:prod'],
      }),
      makeNode('b@1.0.0', {
        dependencies: ['c@1.0.0'],
      }),
      makeNode('c@1.0.0', {
        dependencies: ['a@1.0.0'],
      }),
      makeNode('self@1.0.0', {
        dependencies: ['self@1.0.0'],
      }),
    ])

    const res = populateRawResult(raw)
    const a = res.packages.get('a@1.0.0')!
    const b = res.packages.get('b@1.0.0')!
    const c = res.packages.get('c@1.0.0')!
    const self = res.packages.get('self@1.0.0')!

    expect(a.depth).toBe(1)
    expect(b.depth).toBe(2)
    expect(c.depth).toBe(3)
    expect(self.depth).toBe(1)

    expect(sorted(a.shallowestDependent)).toEqual(['root@0.0.0'])
    expect(sorted(a.flatDependencies)).toEqual(['a@1.0.0', 'b@1.0.0', 'c@1.0.0'])
    expect(sorted(a.flatDependents)).toEqual([
      'a@1.0.0',
      'b@1.0.0',
      'c@1.0.0',
      'root@0.0.0',
    ])
    expect(sorted(c.flatClusters)).toEqual(['dep:prod'])

    expect(sorted(self.flatDependencies)).toEqual(['self@1.0.0'])
    expect(sorted(self.flatDependents)).toEqual(['root@0.0.0', 'self@1.0.0'])
    expect(sorted(self.shallowestDependent)).toEqual(['root@0.0.0'])
  })

  it('propagates clusters only from non-workspace nodes and stops at workspace boundaries', () => {
    const raw = makeRaw([
      makeNode('ws-root@0.0.0', {
        dependencies: ['a@1.0.0'],
        clusters: ['ws-only'],
        workspace: true,
      }),
      makeNode('a@1.0.0', {
        dependencies: ['ws-child@0.0.0', 'b@1.0.0'],
        clusters: ['dep:prod'],
      }),
      makeNode('ws-child@0.0.0', {
        dependencies: ['c@1.0.0'],
        workspace: true,
      }),
      makeNode('b@1.0.0', {
        dependencies: ['d@1.0.0'],
        clusters: ['catalog:default'],
      }),
      makeNode('c@1.0.0'),
      makeNode('d@1.0.0'),
    ])

    const res = populateRawResult(raw)
    expect(sorted(res.packages.get('ws-root@0.0.0')!.flatClusters)).toEqual(['ws-only'])
    expect(sorted(res.packages.get('a@1.0.0')!.flatClusters)).toEqual(['dep:prod'])
    expect(sorted(res.packages.get('ws-child@0.0.0')!.flatClusters)).toEqual(['dep:prod'])
    // ws-child is a workspace, so it does NOT propagate dep:prod down to c
    expect(sorted(res.packages.get('c@1.0.0')!.flatClusters)).toEqual([])
    expect(sorted(res.packages.get('d@1.0.0')!.flatClusters)).toEqual(['catalog:default', 'dep:prod'])
  })

  it('excludes peer edges from flatDependencies/depth/clusters while keeping dependents and flagging peer-only orphans', () => {
    const raw = makeRaw([
      makeNode('root@0.0.0', {
        dependencies: ['plugin@1.0.0'],
        workspace: true,
      }),
      makeNode('plugin@1.0.0', {
        dependencies: ['framework@1.0.0'],
        peerDependencies: ['framework@1.0.0'],
        clusters: ['dep:prod'],
      }),
      makeNode('framework@1.0.0', {
        dependencies: ['core@1.0.0'],
      }),
      makeNode('core@1.0.0'),
      makeNode('extraneous@1.0.0', {
        dependencies: ['missing@9.9.9'],
      }),
    ])

    const res = populateRawResult(raw)
    const root = res.packages.get('root@0.0.0')!
    const plugin = res.packages.get('plugin@1.0.0')!
    const framework = res.packages.get('framework@1.0.0')!
    const core = res.packages.get('core@1.0.0')!
    const extraneous = res.packages.get('extraneous@1.0.0')!

    // Peer edge does not pull framework or core into plugin or root flatDependencies
    expect(sorted(plugin.flatDependencies)).toEqual([])
    expect(sorted(root.flatDependencies)).toEqual(['plugin@1.0.0'])

    // Peer target and its non-peer descendants still record plugin and root in flatDependents
    expect(sorted(framework.dependents)).toEqual(['plugin@1.0.0'])
    expect(sorted(framework.flatDependents)).toEqual(['plugin@1.0.0', 'root@0.0.0'])
    expect(sorted(core.flatDependents)).toEqual(['framework@1.0.0', 'plugin@1.0.0', 'root@0.0.0'])

    // Peer edge does not propagate clusters
    expect(sorted(framework.flatClusters)).toEqual([])

    // Peer-only and extraneous nodes are normalized as orphaned at depth 1
    expect(framework.depth).toBe(1)
    expect(framework.orphaned).toBe(true)
    expect(core.depth).toBe(1)
    expect(core.orphaned).toBe(true)
    expect(extraneous.depth).toBe(1)
    expect(extraneous.orphaned).toBe(true)
    expect(plugin.orphaned).toBeUndefined()
  })

  it('propagates transitive dependents across chained peer edges without leaking flatDependencies', () => {
    const raw = makeRaw([
      makeNode('root@0.0.0', {
        dependencies: ['a@1.0.0'],
        workspace: true,
      }),
      makeNode('a@1.0.0', {
        dependencies: ['b@1.0.0'],
        peerDependencies: ['b@1.0.0'],
      }),
      makeNode('b@1.0.0', {
        dependencies: ['c@1.0.0'],
        peerDependencies: ['c@1.0.0'],
      }),
      makeNode('c@1.0.0', {
        dependencies: ['d@1.0.0'],
      }),
      makeNode('d@1.0.0'),
    ])

    const res = populateRawResult(raw)
    expect(sorted(res.packages.get('a@1.0.0')!.flatDependencies)).toEqual([])
    expect(sorted(res.packages.get('b@1.0.0')!.flatDependencies)).toEqual([])
    expect(sorted(res.packages.get('c@1.0.0')!.flatDependencies)).toEqual(['d@1.0.0'])
    expect(sorted(res.packages.get('d@1.0.0')!.flatDependents)).toEqual([
      'a@1.0.0',
      'b@1.0.0',
      'c@1.0.0',
      'root@0.0.0',
    ])
  })
})
