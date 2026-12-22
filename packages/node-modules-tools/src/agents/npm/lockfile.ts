import type { ListPackageDependenciesOptions, PackageNodeRaw } from '../../types'
import fs from 'node:fs'
import { dirname, join, normalize, relative, resolve } from 'pathe'
import { CLUSTER_DEP_DEV, CLUSTER_DEP_PROD } from '../../constants'

interface NpmLockfilePackageEntry {
  name?: string
  version?: string
  resolved?: string
  link?: boolean
  dev?: boolean
  devOptional?: boolean
  extraneous?: boolean
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
}

interface NpmHiddenLockfile {
  lockfileVersion?: number
  packages?: Record<string, NpmLockfilePackageEntry>
}

interface NpmPackageManifest {
  name?: string
  version?: string
  private?: boolean
  packageManager?: string
  workspaces?: string[] | { packages?: string[] }
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
}

function walkUp(startDir: string, predicate: (dir: string) => boolean): string | undefined {
  let dir = resolve(startDir)
  while (true) {
    if (predicate(dir))
      return dir
    const parent = dirname(dir)
    if (parent === dir)
      return undefined
    dir = parent
  }
}

export function resolveNpmRootFromDisk(options: ListPackageDependenciesOptions): string | undefined {
  return walkUp(
    options.cwd,
    dir => fs.existsSync(join(dir, 'package.json')) || fs.existsSync(join(dir, 'node_modules')),
  )
}

async function readJsonFile<T>(filepath: string): Promise<T | null> {
  try {
    const parsed = JSON.parse(await fs.promises.readFile(filepath, 'utf-8'))
    return parsed && typeof parsed === 'object'
      ? parsed as T
      : null
  }
  catch {
    return null
  }
}

function extractNpmVersion(packageManager: unknown): string | undefined {
  if (typeof packageManager !== 'string')
    return undefined
  return /^npm@([^+\s]+)/.exec(packageManager.trim())?.[1]
}

export async function getNpmVersionFromDisk(
  options: ListPackageDependenciesOptions,
  root: string,
): Promise<string | undefined> {
  const fromRoot = extractNpmVersion((await readJsonFile<NpmPackageManifest>(join(root, 'package.json')))?.packageManager)
  if (fromRoot)
    return fromRoot

  if (normalize(options.cwd) !== normalize(root))
    return extractNpmVersion((await readJsonFile<NpmPackageManifest>(join(options.cwd, 'package.json')))?.packageManager)

  return undefined
}

function extractPackageNameFromLocation(location: string): string | undefined {
  const marker = 'node_modules/'
  const idx = location.lastIndexOf(marker)
  return idx === -1
    ? undefined
    : (location.slice(idx + marker.length) || undefined)
}

function compileSimpleWorkspacePattern(rawPattern: string): RegExp | null {
  const pattern = rawPattern.trim().replace(/^\.\//, '').replace(/\/+$/, '')
  if (!pattern || pattern.includes('**') || pattern.startsWith('!') || /[{}[\]?]/.test(pattern))
    return null
  const escaped = pattern
    .replace(/[.+^$|()\\]/g, '\\$&')
    .replace(/\*/g, '[^/]*')
  return new RegExp(`^${escaped}$`)
}

function getWorkspacePatterns(workspaces: NpmPackageManifest['workspaces']): string[] {
  const list = Array.isArray(workspaces)
    ? workspaces
    : (workspaces && typeof workspaces === 'object' && Array.isArray(workspaces.packages)
        ? workspaces.packages
        : [])
  return list.filter((p): p is string => typeof p === 'string')
}

function synthesizeIdentity(
  name: string | undefined,
  version: string | undefined,
  filepath: string,
  root: string,
  fallbackName: string,
) {
  let resolvedName = name
  if (!resolvedName) {
    let relPath = relative(root, filepath)
    if (relPath === '.')
      relPath = ''
    const suffix = relPath.toLowerCase().replace(/[^a-z0-9-]+/g, '_').slice(0, 20)
    resolvedName = suffix
      ? `#workspace-${suffix}`
      : fallbackName
  }
  const resolvedVersion = version || '0.0.0'
  return { name: resolvedName, version: resolvedVersion, id: `${resolvedName}@${resolvedVersion}` }
}

function parentLocation(location: string): string | null {
  if (!location)
    return null
  const idx = location.lastIndexOf('/node_modules/')
  return idx !== -1
    ? location.slice(0, idx)
    : ''
}

export async function tryListNpmDependenciesFromLockfile(
  options: ListPackageDependenciesOptions,
  root: string,
): Promise<Map<string, PackageNodeRaw> | null> {
  if (normalize(options.cwd) !== normalize(root))
    return null

  const hiddenLockfilePath = join(root, 'node_modules', '.package-lock.json')
  if (!fs.existsSync(hiddenLockfilePath))
    return null

  const [lockfile, rootPkg] = await Promise.all([
    readJsonFile<NpmHiddenLockfile>(hiddenLockfilePath),
    readJsonFile<NpmPackageManifest>(join(root, 'package.json')),
  ])
  if (!lockfile || !rootPkg)
    return null
  if (lockfile.lockfileVersion !== 2 && lockfile.lockfileVersion !== 3)
    return null
  if (!lockfile.packages || typeof lockfile.packages !== 'object')
    return null

  const workspaceRegexes: RegExp[] = []
  for (const pattern of getWorkspacePatterns(rootPkg.workspaces)) {
    const regex = compileSimpleWorkspacePattern(pattern)
    if (!regex)
      return null
    workspaceRegexes.push(regex)
  }

  const lockPackages = lockfile.packages
  const linkTargets = new Map<string, string>()
  const incomingLinkName = new Map<string, string>()

  for (const [loc, entry] of Object.entries(lockPackages)) {
    if (entry?.link === true && typeof entry.resolved === 'string') {
      const target = entry.resolved.replace(/^\.\//, '').replace(/\/+$/, '')
      linkTargets.set(loc, target)
      const linkName = extractPackageNameFromLocation(loc)
      if (linkName && !incomingLinkName.has(target))
        incomingLinkName.set(target, linkName)
    }
  }

  const workspaceLocations: string[] = []
  if (workspaceRegexes.length > 0) {
    for (const [loc, entry] of Object.entries(lockPackages)) {
      if (!loc || loc.startsWith('node_modules/') || entry?.link === true)
        continue
      const normalizedLoc = loc.replace(/^\.\//, '').replace(/\/+$/, '')
      if (workspaceRegexes.some(re => re.test(normalizedLoc)))
        workspaceLocations.push(loc)
    }
    workspaceLocations.sort()
  }
  const workspaceLocationSet = new Set(workspaceLocations)

  const workspaceManifests = await Promise.all(
    workspaceLocations.map(loc => readJsonFile<NpmPackageManifest>(join(root, loc, 'package.json'))),
  )
  if (workspaceManifests.includes(null))
    return null

  const packages = new Map<string, PackageNodeRaw>()
  const packageSpecByLocation = new Map<string, string>()

  const rootIdentity = synthesizeIdentity(rootPkg.name, rootPkg.version, root, root, '#workspace-root')
  const rootNode: PackageNodeRaw = {
    name: rootIdentity.name,
    version: rootIdentity.version,
    spec: rootIdentity.id,
    private: rootPkg.private,
    filepath: root,
    workspace: true,
    dependencies: new Set(),
    clusters: new Set(),
  }
  packageSpecByLocation.set('', rootNode.spec)
  packages.set(rootNode.spec, rootNode)

  const workspaceNodes = workspaceLocations.map((loc, i) => {
    const manifest = workspaceManifests[i]!
    const entry = lockPackages[loc]
    const filepath = join(root, loc)
    const { name, version, id } = synthesizeIdentity(
      manifest.name || entry?.name || incomingLinkName.get(loc),
      manifest.version || entry?.version,
      filepath,
      root,
      `#workspace-package-${i + 1}`,
    )
    const node: PackageNodeRaw = {
      spec: id,
      name,
      version,
      filepath,
      dependencies: new Set(),
      private: manifest.private,
      workspace: true,
      clusters: new Set(),
    }
    packageSpecByLocation.set(loc, node.spec)
    packages.set(node.spec, node)
    return { location: loc, manifest, node }
  })

  // Register prod before dev so duplicate specs across prod+dev keep `dep:prod` (matching npm query).
  const prodEntries: Array<[string, NpmLockfilePackageEntry]> = []
  const devEntries: Array<[string, NpmLockfilePackageEntry]> = []

  for (const [loc, entry] of Object.entries(lockPackages)) {
    if (!loc || !entry || entry.link === true || entry.extraneous === true || workspaceLocationSet.has(loc))
      continue
    if (entry.dev || entry.devOptional)
      devEntries.push([loc, entry])
    else
      prodEntries.push([loc, entry])
  }

  function registerEntry(loc: string, entry: NpmLockfilePackageEntry, cluster: string) {
    if (packageSpecByLocation.has(loc))
      return
    const name = entry.name || extractPackageNameFromLocation(loc) || incomingLinkName.get(loc)
    const version = entry.version
    if (typeof name !== 'string' || !name || typeof version !== 'string')
      return
    const id = `${name}@${version}`
    packageSpecByLocation.set(loc, id)
    if (!packages.has(id)) {
      packages.set(id, {
        name,
        version,
        spec: id,
        private: undefined,
        filepath: join(root, loc),
        workspace: false,
        dependencies: new Set(),
        clusters: new Set([cluster]),
      })
    }
  }

  for (const [loc, entry] of prodEntries)
    registerEntry(loc, entry, CLUSTER_DEP_PROD)
  for (const [loc, entry] of devEntries)
    registerEntry(loc, entry, CLUSTER_DEP_DEV)

  function resolveDepSpec(fromLoc: string, depName: string): string | undefined {
    let curr: string | null = fromLoc
    while (curr !== null) {
      const candidate = curr
        ? `${curr}/node_modules/${depName}`
        : `node_modules/${depName}`
      const directSpec = packageSpecByLocation.get(candidate)
      if (directSpec)
        return directSpec
      const linkTarget = linkTargets.get(candidate)
      if (linkTarget !== undefined) {
        const linkedSpec = packageSpecByLocation.get(linkTarget)
        if (linkedSpec)
          return linkedSpec
      }
      curr = parentLocation(curr)
    }
    return undefined
  }

  function linkDependencies(
    fromLoc: string,
    node: PackageNodeRaw,
    depMaps: Array<Record<string, string> | undefined>,
  ) {
    for (const depMap of depMaps) {
      if (!depMap)
        continue
      for (const depName of Object.keys(depMap)) {
        const targetSpec = resolveDepSpec(fromLoc, depName)
        if (targetSpec && targetSpec !== node.spec)
          node.dependencies.add(targetSpec)
      }
    }
  }

  linkDependencies('', rootNode, [
    rootPkg.dependencies,
    rootPkg.devDependencies,
    rootPkg.optionalDependencies,
    rootPkg.peerDependencies,
  ])

  for (const { location, manifest, node } of workspaceNodes) {
    linkDependencies(location, node, [
      manifest.dependencies,
      manifest.devDependencies,
      manifest.optionalDependencies,
      manifest.peerDependencies,
    ])
  }

  for (const [loc, entry] of [
    ...prodEntries,
    ...devEntries,
  ]) {
    const spec = packageSpecByLocation.get(loc)
    const pkg = spec
      ? packages.get(spec)
      : undefined
    if (pkg) {
      linkDependencies(loc, pkg, [
        entry.dependencies,
        entry.optionalDependencies,
        entry.peerDependencies,
      ])
    }
  }

  return packages
}
