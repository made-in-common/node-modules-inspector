import type { ListPackageDependenciesOptions, PackageNodeRaw } from '../../types'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import process from 'node:process'
import { load as yamlLoad, loadAll as yamlLoadAll } from 'js-yaml'
import { dirname, isAbsolute, join, normalize, relative, resolve } from 'pathe'
import { CLUSTER_DEP_DEV, CLUSTER_DEP_PROD } from '../../constants'

export interface PnpmModulesManifest {
  packageManager?: string
  nodeLinker?: string
  virtualStoreDir?: string
  virtualStoreDirMaxLength?: number
}

export interface PnpmWorkspaceConfig {
  catalog?: Record<string, string>
  catalogs?: Record<string, Record<string, string>>
  sharedWorkspaceLockfile?: boolean
  modulesDir?: string
}

type PnpmImporterDep = { version: string } | string

interface PnpmLockfileImporter {
  dependencies?: Record<string, PnpmImporterDep>
  devDependencies?: Record<string, PnpmImporterDep>
  optionalDependencies?: Record<string, PnpmImporterDep>
  packageManagerDependencies?: Record<string, unknown>
}

interface PnpmLockfilePackage {
  name?: string
  version?: string
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
}

interface PnpmLockfileSnapshot {
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
}

interface PnpmLockfileData {
  lockfileVersion?: string | number
  importers?: Record<string, PnpmLockfileImporter>
  dependencies?: Record<string, PnpmImporterDep>
  devDependencies?: Record<string, PnpmImporterDep>
  optionalDependencies?: Record<string, PnpmImporterDep>
  packages?: Record<string, PnpmLockfilePackage>
  snapshots?: Record<string, PnpmLockfileSnapshot>
}

interface ProjectManifestMinimal {
  name?: string
  version?: string
  private?: boolean
  packageManager?: string
}

const NODE_MODULES_SEGMENT = '/node_modules'
const DEFAULT_VIRTUAL_STORE_DIR_MAX_LENGTH = process.platform === 'win32'
  ? 60
  : 120

/**
 * Resolve the `node_modules` directory where the alias symlinks for a
 * package's direct dependencies live.
 */
export function resolveDependenciesNodeModulesDir(filepath: string): string {
  const path = normalize(filepath)
  const index = path.lastIndexOf(`${NODE_MODULES_SEGMENT}/`)
  return index === -1
    ? join(path, 'node_modules')
    : path.slice(0, index + NODE_MODULES_SEGMENT.length)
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

export function resolvePnpmRootFromDisk(options: ListPackageDependenciesOptions): string | undefined {
  if (options.workspace !== false) {
    const workspaceRoot = walkUp(options.cwd, dir => fs.existsSync(join(dir, 'pnpm-workspace.yaml')))
    if (workspaceRoot)
      return workspaceRoot
  }
  return walkUp(
    options.cwd,
    dir =>
      fs.existsSync(join(dir, 'pnpm-lock.yaml'))
      || fs.existsSync(join(dir, 'node_modules', '.modules.yaml'))
      || fs.existsSync(join(dir, 'package.json'))
      || fs.existsSync(join(dir, 'node_modules')),
  )
}

export async function readPnpmModulesYaml(root: string): Promise<PnpmModulesManifest | null> {
  try {
    const raw = await fs.promises.readFile(join(root, 'node_modules', '.modules.yaml'), 'utf-8')
    const parsed = raw.trimStart().startsWith('{')
      ? JSON.parse(raw)
      : yamlLoad(raw)
    return parsed && typeof parsed === 'object'
      ? parsed as PnpmModulesManifest
      : null
  }
  catch {
    return null
  }
}

export async function readPnpmWorkspaceYaml(root: string): Promise<PnpmWorkspaceConfig | null> {
  const filepath = join(root, 'pnpm-workspace.yaml')
  if (!fs.existsSync(filepath))
    return null
  try {
    const parsed = yamlLoad(await fs.promises.readFile(filepath, 'utf-8'))
    return parsed && typeof parsed === 'object'
      ? parsed as PnpmWorkspaceConfig
      : null
  }
  catch {
    return null
  }
}

function extractPnpmVersion(packageManager: unknown): string | undefined {
  if (typeof packageManager !== 'string')
    return undefined
  return /^pnpm@([^+\s]+)/.exec(packageManager.trim())?.[1]
}

async function readPackageJson(dir: string): Promise<ProjectManifestMinimal | null> {
  try {
    const parsed = JSON.parse(await fs.promises.readFile(join(dir, 'package.json'), 'utf-8'))
    return parsed && typeof parsed === 'object'
      ? parsed as ProjectManifestMinimal
      : null
  }
  catch {
    return null
  }
}

export async function getPnpmVersionFromDisk(
  options: ListPackageDependenciesOptions,
  root: string,
  modulesManifest: PnpmModulesManifest | null,
): Promise<string | undefined> {
  const fromModules = extractPnpmVersion(modulesManifest?.packageManager)
  if (fromModules)
    return fromModules

  const fromRootPkg = extractPnpmVersion((await readPackageJson(root))?.packageManager)
  if (fromRootPkg)
    return fromRootPkg

  if (normalize(options.cwd) !== normalize(root))
    return extractPnpmVersion((await readPackageJson(options.cwd))?.packageManager)

  return undefined
}

function indexOfDepPathSuffix(depPath: string): { peersIndex: number, patchHashIndex: number } {
  if (!depPath.endsWith(')'))
    return { peersIndex: -1, patchHashIndex: -1 }
  let open = 1
  for (let i = depPath.length - 2; i >= 0; i--) {
    if (depPath[i] === '(') {
      open--
    }
    else if (depPath[i] === ')') {
      open++
    }
    else if (!open) {
      if (depPath.slice(i + 1).startsWith('(patch_hash=')) {
        return {
          patchHashIndex: i + 1,
          peersIndex: depPath.indexOf('(', i + 2),
        }
      }
      return { patchHashIndex: -1, peersIndex: i + 1 }
    }
  }
  return { peersIndex: -1, patchHashIndex: -1 }
}

function removeDepPathSuffix(depPath: string): string {
  const { peersIndex, patchHashIndex } = indexOfDepPathSuffix(depPath)
  if (patchHashIndex !== -1)
    return depPath.slice(0, patchHashIndex)
  if (peersIndex !== -1)
    return depPath.slice(0, peersIndex)
  return depPath
}

export function refToRelative(reference: string, pkgName: string): string | null {
  if (reference.startsWith('link:'))
    return null
  if (reference[0] === '/')
    return reference.slice(1)
  if (reference[0] === '@')
    return reference
  const atIndex = reference.indexOf('@')
  if (atIndex === -1)
    return `${pkgName}@${reference}`
  const colonIndex = reference.indexOf(':')
  const bracketIndex = reference.indexOf('(')
  if ((colonIndex === -1 || atIndex < colonIndex) && (bracketIndex === -1 || atIndex < bracketIndex))
    return reference
  return `${pkgName}@${reference}`
}

export function parseDepPathNameVersion(
  depPath: string,
  pkgMeta?: PnpmLockfilePackage,
): { name: string, version: string } {
  const normalized = depPath[0] === '/'
    ? depPath.slice(1)
    : depPath
  const sepIndex = normalized.indexOf('@', 1)
  if (sepIndex === -1) {
    return {
      name: pkgMeta?.name || normalized,
      version: pkgMeta?.version || normalized,
    }
  }
  const rawVersion = normalized.slice(sepIndex + 1)
  return {
    name: pkgMeta?.name || normalized.slice(0, sepIndex),
    version: pkgMeta?.version || removeDepPathSuffix(rawVersion) || rawVersion,
  }
}

export function depPathToFilename(
  depPath: string,
  maxLengthWithoutHash = DEFAULT_VIRTUAL_STORE_DIR_MAX_LENGTH,
): string {
  const unescaped = depPath.startsWith('file:')
    ? depPath.replace(':', '+')
    : (depPath[0] === '/'
        ? depPath.slice(1)
        : depPath)
  let filename = unescaped.replace(/[\\/:*?"<>|#]/g, '+')
  if (filename.includes('(')) {
    filename = filename
      .replace(/\)$/, '')
      .replace(/\)\(|\(|\)/g, '_')
  }
  if (filename.length > maxLengthWithoutHash || (filename !== filename.toLowerCase() && !filename.startsWith('file+'))) {
    const hash = createHash('sha256').update(filename).digest('hex').slice(0, 32)
    return `${filename.slice(0, maxLengthWithoutHash - 33)}_${hash}`
  }
  return filename
}

function parsePnpmLockfileYaml(raw: string): PnpmLockfileData | null {
  const isMultiDoc = raw.startsWith('---') || raw.includes('\n---')
  if (!isMultiDoc) {
    const parsed = yamlLoad(raw)
    return parsed && typeof parsed === 'object'
      ? parsed as PnpmLockfileData
      : null
  }
  // pnpm v12+ writes multi-document lockfiles where document 0 holds
  // packageManagerDependencies and the final document holds project importers.
  const docs = yamlLoadAll(raw).filter((d): d is PnpmLockfileData => Boolean(d && typeof d === 'object'))
  for (let i = docs.length - 1; i >= 0; i--) {
    const doc = docs[i]
    if (!doc)
      continue
    if (doc.importers) {
      const importerKeys = Object.keys(doc.importers)
      const isPmOnlyDoc = importerKeys.length === 1
        && importerKeys[0] === '.'
        && Boolean(doc.importers['.']?.packageManagerDependencies)
        && !doc.importers['.']?.dependencies
        && !doc.importers['.']?.devDependencies
        && !doc.importers['.']?.optionalDependencies
      if (!isPmOnlyDoc)
        return doc
    }
    else if (doc.dependencies || doc.devDependencies || doc.optionalDependencies) {
      return doc
    }
  }
  return docs[docs.length - 1] ?? null
}

function extractImporterRef(entry: PnpmImporterDep | undefined): string | undefined {
  return typeof entry === 'string'
    ? entry
    : entry?.version
}

function lexCompare(a: string, b: string): number {
  return a < b
    ? -1
    : a > b
      ? 1
      : 0
}

function resolveVirtualStoreDir(modulesDir: string, modulesManifest: PnpmModulesManifest | null): string | null {
  const raw = modulesManifest?.virtualStoreDir
  const candidate = raw
    ? (isAbsolute(raw)
        ? normalize(raw)
        : join(modulesDir, raw))
    : join(modulesDir, '.pnpm')
  const normalizedModulesDir = normalize(modulesDir)
  // Global virtual store lives outside the project's node_modules — fall back to CLI.
  if (candidate !== normalizedModulesDir && !candidate.startsWith(`${normalizedModulesDir}/`))
    return null
  return candidate
}

function resolveHoistedPath(
  aliasName: string,
  realName: string,
  parentNmDir: string,
  rootModulesDir: string,
): string {
  const parentCandidate = join(parentNmDir, aliasName)
  if (fs.existsSync(parentCandidate))
    return parentCandidate
  const rootAliasCandidate = join(rootModulesDir, aliasName)
  if (fs.existsSync(rootAliasCandidate))
    return rootAliasCandidate
  return join(rootModulesDir, realName)
}

export async function tryListPnpmDependenciesFromLockfile(
  options: ListPackageDependenciesOptions,
  root: string,
  catalogsMap: Record<string, Record<string, string>>,
  modulesManifest: PnpmModulesManifest | null,
  workspaceYaml: PnpmWorkspaceConfig | null,
): Promise<Map<string, PackageNodeRaw> | null> {
  // `--recursive --ignore-workspace` discovers arbitrary subdirectory package.json files
  // outside the lockfile's importers; defer to CLI for exact parity.
  if (options.monorepo && options.workspace === false)
    return null
  if (workspaceYaml?.sharedWorkspaceLockfile === false)
    return null
  if (workspaceYaml?.modulesDir && workspaceYaml.modulesDir !== 'node_modules')
    return null
  if (modulesManifest?.nodeLinker === 'pnp')
    return null

  const wantedLockfilePath = join(root, 'pnpm-lock.yaml')
  const modulesDir = join(root, 'node_modules')
  if (!fs.existsSync(wantedLockfilePath) || !fs.existsSync(modulesDir))
    return null

  const virtualStoreDir = resolveVirtualStoreDir(modulesDir, modulesManifest)
  if (!virtualStoreDir)
    return null
  const resolvedVirtualStoreDir: string = virtualStoreDir

  const isHoisted = modulesManifest?.nodeLinker === 'hoisted'
  const currentLockfilePath = join(virtualStoreDir, 'lock.yaml')
  const hasCurrentLockfile = !isHoisted && fs.existsSync(currentLockfilePath)
  if (!hasCurrentLockfile && !isHoisted && !fs.existsSync(virtualStoreDir))
    return null

  let lockfile: PnpmLockfileData | null
  try {
    lockfile = parsePnpmLockfileYaml(
      await fs.promises.readFile(hasCurrentLockfile ? currentLockfilePath : wantedLockfilePath, 'utf-8'),
    )
  }
  catch {
    return null
  }
  if (!lockfile)
    return null

  const majorVersion = Number.parseInt(String(lockfile.lockfileVersion ?? ''), 10)
  if (Number.isNaN(majorVersion) || majorVersion < 6 || majorVersion > 9)
    return null

  let importers: Record<string, PnpmLockfileImporter>
  if (lockfile.importers && typeof lockfile.importers === 'object') {
    importers = lockfile.importers
  }
  else if (majorVersion < 9 && (lockfile.dependencies || lockfile.devDependencies || lockfile.optionalDependencies)) {
    importers = {
      '.': {
        dependencies: lockfile.dependencies,
        devDependencies: lockfile.devDependencies,
        optionalDependencies: lockfile.optionalDependencies,
      },
    }
  }
  else {
    return null
  }

  let selectedImporterIds: string[]
  if (options.monorepo) {
    selectedImporterIds = Object.keys(importers)
  }
  else {
    const rel = normalize(relative(root, options.cwd))
    const importerId = (!rel || rel === '.')
      ? '.'
      : rel
    if (!importers[importerId])
      return null
    selectedImporterIds = [importerId]
  }
  if (!selectedImporterIds.length)
    return null

  const packages = new Map<string, PackageNodeRaw>()
  const workspaceByPath = new Map<string, PackageNodeRaw>()
  const importerPathToId = new Map<string, string>()

  for (const importerId of Object.keys(importers)) {
    importerPathToId.set(normalize(importerId === '.'
      ? root
      : join(root, importerId)), importerId)
  }

  const rawWorkspaceEntries = await Promise.all(selectedImporterIds.map(async (importerId) => {
    const importer = importers[importerId]
    const importerPath = normalize(importerId === '.'
      ? root
      : join(root, importerId))
    if (!importer || !fs.existsSync(importerPath))
      return null
    const manifest = await readPackageJson(importerPath)
    let name = manifest?.name
    if (!name) {
      let relPath = relative(root, importerPath)
      if (relPath === '.')
        relPath = ''
      const suffix = relPath.toLowerCase().replace(/[^a-z0-9-]+/g, '_').slice(0, 20)
      name = suffix
        ? `#workspace-${suffix}`
        : '#workspace-root'
    }
    const version = manifest?.version || '0.0.0'
    const node: PackageNodeRaw = {
      spec: `${name}@${version}`,
      name,
      version,
      filepath: importerPath,
      dependencies: new Set(),
      workspace: true,
      clusters: new Set(),
    }
    if (manifest?.private)
      node.private = true
    return { importer, node }
  }))

  const workspaceEntries: Array<{ importer: PnpmLockfileImporter, node: PackageNodeRaw }> = []
  for (const entry of rawWorkspaceEntries) {
    if (!entry)
      return null
    workspaceEntries.push(entry)
    packages.set(entry.node.spec, entry.node)
    workspaceByPath.set(entry.node.filepath, entry.node)
  }

  // Match `pnpm ls --recursive` topological workspace order (dependencies before
  // dependents) so shared packages expanded across workspaces receive the same
  // initial cluster/snapshot order as the CLI path.
  if (workspaceEntries.length > 1) {
    const entryByPath = new Map(workspaceEntries.map(e => [e.node.filepath, e]))
    const visited = new Set<string>()
    const sorted: typeof workspaceEntries = []
    const visit = (entry: typeof workspaceEntries[number]) => {
      const fp = entry.node.filepath
      if (visited.has(fp))
        return
      visited.add(fp)
      for (const map of [entry.importer.dependencies, entry.importer.devDependencies, entry.importer.optionalDependencies]) {
        if (!map)
          continue
        for (const dep of Object.values(map)) {
          const ref = extractImporterRef(dep)
          if (ref && ref.startsWith('link:')) {
            const target = entryByPath.get(normalize(join(fp, ref.slice(5))))
            if (target)
              visit(target)
          }
        }
      }
      sorted.push(entry)
    }
    for (const entry of workspaceEntries)
      visit(entry)
    workspaceEntries.length = 0
    workspaceEntries.push(...sorted)
  }

  const useVirtualStore = !isHoisted && fs.existsSync(virtualStoreDir)
  const virtualStoreDirMaxLength = modulesManifest?.virtualStoreDirMaxLength ?? DEFAULT_VIRTUAL_STORE_DIR_MAX_LENGTH
  const lockPackages = lockfile.packages ?? {}
  const lockSnapshots = lockfile.snapshots ?? {}
  const catalogEntries = Object.entries(catalogsMap)
  const expandedSpecs = new Set<string>()

  function getPackageMeta(depPath: string): PnpmLockfilePackage | undefined {
    return majorVersion >= 9
      ? (lockPackages[removeDepPathSuffix(depPath)] ?? lockPackages[depPath])
      : (lockPackages[`/${depPath}`] ?? lockPackages[depPath])
  }

  function getSnapshot(depPath: string): PnpmLockfileSnapshot | undefined {
    return majorVersion >= 9
      ? lockSnapshots[depPath]
      : (lockPackages[`/${depPath}`] ?? lockPackages[depPath])
  }

  function applyClusters(node: PackageNodeRaw, level: number, clusters: Iterable<string>) {
    if (node.workspace)
      return
    for (const cluster of clusters)
      node.clusters.add(cluster)
    if (level === 1) {
      for (const [catalogName, catalog] of catalogEntries) {
        if (catalog?.[node.name])
          node.clusters.add(`catalog:${catalogName}`)
      }
    }
  }

  function traverse(
    aliasName: string,
    ref: string,
    level: number,
    clusters: Iterable<string>,
    parentNmDir: string,
    importerDir: string,
  ): PackageNodeRaw {
    const depPath = refToRelative(ref, aliasName)

    if (!depPath) {
      // `link:` dependency (workspace package or local directory link)
      const linkedPath = normalize(join(importerDir, ref.slice(5)))
      const workspaceNode = workspaceByPath.get(linkedPath)
      if (workspaceNode) {
        options.traverseFilter?.(workspaceNode)
        return workspaceNode
      }

      const relVersion = `link:${normalize(relative(importerDir, linkedPath))}`
      const spec = `${aliasName}@${relVersion}`
      const node: PackageNodeRaw = packages.get(spec) || {
        spec,
        name: aliasName,
        version: relVersion,
        filepath: linkedPath,
        dependencies: new Set(),
        clusters: new Set(),
      }
      applyClusters(node, level, clusters)

      if (options.traverseFilter?.(node) === false)
        return node
      if (!packages.has(node.spec))
        packages.set(node.spec, node)

      if (level <= options.depth && !expandedSpecs.has(node.spec) && options.dependenciesFilter?.(node) !== false) {
        expandedSpecs.add(node.spec)
        const linkedImporterId = importerPathToId.get(linkedPath)
        const linkedImporter = linkedImporterId ? importers[linkedImporterId] : undefined
        if (linkedImporter) {
          const childDeps: Record<string, string> = {}
          for (const map of [linkedImporter.dependencies, linkedImporter.optionalDependencies]) {
            for (const [k, v] of Object.entries(map ?? {})) {
              const r = extractImporterRef(v)
              if (r)
                childDeps[k] = r
            }
          }
          const childNmDir = join(linkedPath, 'node_modules')
          for (const childAlias of Object.keys(childDeps).sort(lexCompare)) {
            const childRef = childDeps[childAlias]
            if (childRef)
              node.dependencies.add(traverse(childAlias, childRef, level + 1, clusters, childNmDir, linkedPath).spec)
          }
        }
      }
      return node
    }

    const { name: realName, version } = parseDepPathNameVersion(depPath, getPackageMeta(depPath))
    const rawPath = useVirtualStore
      ? join(resolvedVirtualStoreDir, depPathToFilename(depPath, virtualStoreDirMaxLength), 'node_modules', realName)
      : resolveHoistedPath(aliasName, realName, parentNmDir, modulesDir)

    let aliasFilepath: string | undefined
    if (aliasName !== realName) {
      const candidate = join(parentNmDir, aliasName)
      if (fs.existsSync(candidate))
        aliasFilepath = candidate
    }

    const spec = `${aliasName}@${version}`
    const node: PackageNodeRaw = packages.get(spec) || {
      spec,
      name: aliasName,
      resolvedName: aliasName !== realName
        ? realName
        : undefined,
      version,
      filepath: aliasFilepath || rawPath,
      dependencies: new Set(),
      clusters: new Set(),
    }
    applyClusters(node, level, clusters)

    if (options.traverseFilter?.(node) === false)
      return node
    if (!packages.has(node.spec))
      packages.set(node.spec, node)

    if (level <= options.depth && !expandedSpecs.has(node.spec) && options.dependenciesFilter?.(node) !== false) {
      expandedSpecs.add(node.spec)
      const snapshot = getSnapshot(depPath)
      const mergedDeps = snapshot?.dependencies && snapshot?.optionalDependencies
        ? {
            ...snapshot.dependencies,
            ...snapshot.optionalDependencies,
          }
        : (snapshot?.dependencies ?? snapshot?.optionalDependencies)
      if (mergedDeps) {
        const childNmDir = resolveDependenciesNodeModulesDir(rawPath)
        for (const childAlias of Object.keys(mergedDeps).sort(lexCompare)) {
          const childRef = mergedDeps[childAlias]
          if (typeof childRef === 'string')
            node.dependencies.add(traverse(childAlias, childRef, level + 1, clusters, childNmDir, root).spec)
        }
      }
    }

    return node
  }

  if (options.depth >= 0) {
    for (const { importer, node } of workspaceEntries) {
      const workspaceNmDir = join(node.filepath, 'node_modules')
      const depGroups: Array<[Record<string, PnpmImporterDep> | undefined, string]> = [
        [importer.dependencies, CLUSTER_DEP_PROD],
        [importer.devDependencies, CLUSTER_DEP_DEV],
      ]
      for (const [deps, cluster] of depGroups) {
        if (!deps)
          continue
        for (const depName of Object.keys(deps).sort(lexCompare)) {
          const ref = extractImporterRef(deps[depName])
          if (ref)
            node.dependencies.add(traverse(depName, ref, 1, [cluster], workspaceNmDir, node.filepath).spec)
        }
      }
    }
  }

  return packages
}
