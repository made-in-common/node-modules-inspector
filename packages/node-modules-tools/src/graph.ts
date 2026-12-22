import type { ListPackageDependenciesBaseResult, ListPackageDependenciesRawResult, PackageNodeBase } from './types'

const EMPTY_ADJ: number[] = []

/**
 * Populate a raw dependency listing into a base result:
 * inverts edges into `dependents`, computes `depth` / `shallowestDependent`,
 * and accumulates `flatDependencies` / `flatDependents` / `flatClusters`.
 *
 * Pure in-memory transform — safe to run in any environment (no filesystem access).
 */
export function populateRawResult(input: ListPackageDependenciesRawResult): ListPackageDependenciesBaseResult {
  const packages = new Map<string, PackageNodeBase>()
  const n = input.packages.size
  const nodes: PackageNodeBase[] = Array.from({ length: n })
  const specs: string[] = Array.from({ length: n })
  const specToIdx = new Map<string, number>()

  let idx = 0
  for (const [spec, pkg] of input.packages) {
    const node = pkg as PackageNodeBase
    node.dependents = new Set()
    node.flatDependencies = new Set()
    node.flatDependents = new Set()
    node.flatClusters = pkg.clusters.size > 0
      ? new Set(pkg.clusters)
      : new Set()
    node.depth = pkg.workspace ? 0 : Infinity
    node.shallowestDependent = undefined
    packages.set(spec, node)
    nodes[idx] = node
    specs[idx] = spec
    specToIdx.set(spec, idx)
    idx++
  }

  // Build dense integer adjacency lists and populate direct `dependents`
  const nonPeerDeps: number[][] = Array.from({ length: n })
  const peerTargets = new Set<number>()

  for (let i = 0; i < n; i++) {
    const node = nodes[i]!
    if (node.dependencies.size === 0) {
      nonPeerDeps[i] = EMPTY_ADJ
      continue
    }

    const spec = specs[i]!
    const peers = node.peerDependencies
    const hasPeer = peers !== undefined && peers.size > 0
    const nonPeer: number[] = []

    for (const dep of node.dependencies) {
      const depIdx = specToIdx.get(dep)
      if (depIdx === undefined)
        continue
      nodes[depIdx]!.dependents.add(spec)
      // Peer-satisfied edges are not "pulled in" by `node` - they must
      // already be provided by whoever installs it - so they don't count
      // towards transitive dependencies, depth, or cluster propagation.
      if (hasPeer && peers.has(dep))
        peerTargets.add(depIdx)
      else
        nonPeer.push(depIdx)
    }

    nonPeerDeps[i] = nonPeer.length > 0
      ? nonPeer
      : EMPTY_ADJ
  }

  // 1. BFS from workspace roots for shortest-path `depth` and `shallowestDependent`
  const queue = new Int32Array(n)
  let qHead = 0
  let qTail = 0
  for (let i = 0; i < n; i++) {
    if (nodes[i]!.workspace)
      queue[qTail++] = i
  }

  while (qHead < qTail) {
    const u = queue[qHead++]!
    const uSpec = specs[u]!
    const level = nodes[u]!.depth + 1
    const deps = nonPeerDeps[u]!
    for (let j = 0; j < deps.length; j++) {
      const v = deps[j]!
      const vNode = nodes[v]!
      if (vNode.depth > level) {
        vNode.depth = level
        const shallowest = new Set<string>()
        shallowest.add(uSpec)
        vNode.shallowestDependent = shallowest
        queue[qTail++] = v
      }
      else if (vNode.depth === level) {
        vNode.shallowestDependent!.add(uSpec)
      }
    }
  }

  const visited = new Uint32Array(n)
  let stamp = 0
  const stack = new Int32Array(n)

  // 2. Propagate `flatClusters` per unique cluster (non-workspace sources, non-peer edges)
  const clusterSeeds = new Map<string, number[]>()
  for (let i = 0; i < n; i++) {
    const node = nodes[i]!
    if (node.workspace || node.clusters.size === 0)
      continue
    for (const cluster of node.clusters) {
      let seeds = clusterSeeds.get(cluster)
      if (!seeds) {
        seeds = []
        clusterSeeds.set(cluster, seeds)
      }
      seeds.push(i)
    }
  }

  for (const [cluster, seeds] of clusterSeeds) {
    stamp++
    let top = 0
    for (let i = 0; i < seeds.length; i++) {
      const seed = seeds[i]!
      visited[seed] = stamp
      stack[top++] = seed
    }
    while (top > 0) {
      const u = stack[--top]!
      const deps = nonPeerDeps[u]!
      for (let j = 0; j < deps.length; j++) {
        const v = deps[j]!
        if (visited[v] === stamp)
          continue
        visited[v] = stamp
        const vNode = nodes[v]!
        vNode.flatClusters.add(cluster)
        if (!vNode.workspace)
          stack[top++] = v
      }
    }
  }

  // 3. Single forward DFS per node over non-peer edges for `flatDependencies` and `flatDependents`
  for (let i = 0; i < n; i++) {
    if (nonPeerDeps[i]!.length === 0)
      continue

    const uSpec = specs[i]!
    const uFlatDeps = nodes[i]!.flatDependencies
    // Leave `visited[i]` unset so cycles back to `i` are still recorded
    stamp++
    stack[0] = i
    let top = 1

    while (top > 0) {
      const cur = stack[--top]!
      const deps = nonPeerDeps[cur]!
      for (let j = 0; j < deps.length; j++) {
        const v = deps[j]!
        if (visited[v] === stamp)
          continue
        visited[v] = stamp
        stack[top++] = v
        uFlatDeps.add(specs[v]!)
        nodes[v]!.flatDependents.add(uSpec)
      }
    }
  }

  // 4. Mirror `dependents` for peer edges: a peer target (and its non-peer
  //    descendants) is still used by its peer dependents and their transitive
  //    dependents, even though peer edges are excluded from `flatDependencies`.
  for (const targetIdx of peerTargets) {
    const targetNode = nodes[targetIdx]!
    const targetFlatDependents = targetNode.flatDependents
    const added: string[] = []
    stamp++
    stack[0] = targetIdx
    let top = 1

    while (top > 0) {
      const cur = stack[--top]!
      for (const depSpec of nodes[cur]!.dependents) {
        const parentIdx = specToIdx.get(depSpec)!
        if (visited[parentIdx] === stamp)
          continue
        visited[parentIdx] = stamp
        stack[top++] = parentIdx
        if (!targetFlatDependents.has(depSpec)) {
          targetFlatDependents.add(depSpec)
          added.push(depSpec)
        }
      }
    }

    if (added.length > 0 && targetNode.flatDependencies.size > 0) {
      for (const descSpec of targetNode.flatDependencies) {
        const descFlatDependents = nodes[specToIdx.get(descSpec)!]!.flatDependents
        for (let i = 0; i < added.length; i++)
          descFlatDependents.add(added[i]!)
      }
    }
  }

  // 5. Packages never reached by the BFS above (e.g. only reachable via
  //    peer edges, or genuinely orphaned/extraneous installs) are left at
  //    `Infinity`. Treat them as direct children of the workspace so they still
  //    show up in depth-based views, but flag them so callers can tell them apart.
  for (let i = 0; i < n; i++) {
    const node = nodes[i]!
    if (node.depth === Infinity) {
      node.depth = 1
      node.orphaned = true
    }
  }

  return {
    ...input,
    packages,
  }
}
