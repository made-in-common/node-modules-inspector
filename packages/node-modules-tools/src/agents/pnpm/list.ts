import type { PackageDependencyHierarchy } from '@pnpm/list'
import type { ProjectManifest } from '@pnpm/types'
import type { ListPackageDependenciesOptions, ListPackageDependenciesRawResult, PackageNodeRaw } from '../../types'
import type { PnpmModulesManifest, PnpmWorkspaceConfig } from './lockfile'
import fs from 'node:fs'
import { dirname, join, relative } from 'pathe'
import { x } from 'tinyexec'
import { CLUSTER_DEP_DEV, CLUSTER_DEP_PROD } from '../../constants'
import { JsonParseStreamError } from '../../json-parse-stream'
import {
  getPnpmVersionFromDisk,
  readPnpmModulesYaml,
  readPnpmWorkspaceYaml,
  resolveDependenciesNodeModulesDir,
  resolvePnpmRootFromDisk,
  tryListPnpmDependenciesFromLockfile,
} from './lockfile'

type PnpmPackageNode = Pick<ProjectManifest, 'description' | 'license' | 'author' | 'homepage'> & {
  alias: string | undefined
  version: string
  path: string
  resolved?: string
  from: string
  repository?: string
  dependencies?: Record<string, PnpmPackageNode>
}

type PnpmDependencyHierarchy = Pick<PackageDependencyHierarchy, 'name' | 'version' | 'path'>
  & Required<Pick<PackageDependencyHierarchy, 'private'>>
  & {
    dependencies?: Record<string, PnpmPackageNode>
    devDependencies?: Record<string, PnpmPackageNode>
    optionalDependencies?: Record<string, PnpmPackageNode>
    unsavedDependencies?: Record<string, PnpmPackageNode>
  }

async function resolveRoot(options: ListPackageDependenciesOptions) {
  const fromDisk = resolvePnpmRootFromDisk(options)
  if (fromDisk)
    return fromDisk

  let raw: string | undefined
  if (options.workspace === false) {
    try {
      raw = (await x('pnpm', ['root'], {
        throwOnError: true,
        nodeOptions: { cwd: options.cwd },
      }))
        .stdout
        .trim()
    }
    catch (err) {
      console.error('Failed to resolve root directory')
      console.error(err)
    }
  }
  else {
    try {
      raw = (await x('pnpm', ['root', '-w'], {
        throwOnError: true,
        nodeOptions: { cwd: options.cwd },
      }))
        .stdout
        .trim()
    }
    catch {
      try {
        raw = (await x('pnpm', ['root'], {
          throwOnError: true,
          nodeOptions: { cwd: options.cwd },
        }))
          .stdout
          .trim()
      }
      catch (err) {
        console.error('Failed to resolve root directory')
        console.error(err)
      }
    }
  }
  return raw
    ? dirname(raw)
    : options.cwd
}

async function getPnpmVersion(
  options: ListPackageDependenciesOptions,
  root: string,
  modulesManifest: PnpmModulesManifest | null,
) {
  const fromDisk = await getPnpmVersionFromDisk(options, root, modulesManifest)
  if (fromDisk)
    return fromDisk

  try {
    const raw = await x('pnpm', ['--version'], {
      throwOnError: true,
      nodeOptions: { cwd: options.cwd },
    })
    return raw.stdout.trim()
  }
  catch (err) {
    console.error('Failed to get pnpm version')
    console.error(err)
    return undefined
  }
}

async function getDependenciesTree(options: ListPackageDependenciesOptions): Promise<PnpmDependencyHierarchy[]> {
  const args = [
    'ls',
    '--json',
    '--depth',
    String(options.depth),
  ]
  if (options.monorepo)
    args.push('--recursive')
  if (options.workspace === false)
    args.push('--ignore-workspace')
  const process = x('pnpm', args, {
    throwOnError: true,
    nodeOptions: {
      stdio: 'pipe',
      cwd: options.cwd,
    },
  })

  const json = await import('../../json-parse-stream')
    .then(r => r.parseJsonStreamWithConcatArrays<PnpmDependencyHierarchy>(process.process!.stdout!, 'pnpm ls'))
    .catch((err) => {
      if (err instanceof JsonParseStreamError) {
        try {
          if (err.data.error?.message === 'Invalid string length') {
            console.error(`pnpm ls output is too large to parse, please try using the --depth=${String(Math.ceil(options.depth / 3 * 2))} option to limit the depth of the dependency tree`)
          }
        }
        catch {}
      }
      throw err
    })

  if (!Array.isArray(json))
    throw new TypeError(`Failed to parse \`pnpm ls\` output, expected an array but got: ${String(json)}`)

  return json
}

function extractCatalogs(data: PnpmWorkspaceConfig | null): Record<string, Record<string, string>> {
  if (!data)
    return {}
  return {
    ...data.catalogs || {},
    default: data.catalog as Record<string, string>,
  }
}

export async function getCatalogs(root: string): Promise<Record<string, Record<string, string>>> {
  const data = await readPnpmWorkspaceYaml(root)
  return extractCatalogs(data)
}

export async function listPnpmPackagesFromCli(
  options: ListPackageDependenciesOptions,
  root: string,
  catalogsMap: Record<string, Record<string, string>>,
): Promise<Map<string, PackageNodeRaw>> {
  const tree = await getDependenciesTree(options)
  const packages = new Map<string, PackageNodeRaw>()

  const workspacePackages = tree.map((pkg) => {
    let name = pkg.name
    if (!name) {
      let path = relative(root, pkg.path)
      if (path === '.')
        path = ''
      const suffix = path.toLowerCase().replace(/[^a-z0-9-]+/g, '_').slice(0, 20)
      name = suffix
        ? `#workspace-${suffix}`
        : '#workspace-root'
    }
    const version = pkg.version || '0.0.0'
    const node: PackageNodeRaw = {
      spec: `${name}@${version}`,
      name,
      version,
      filepath: pkg.path,
      dependencies: new Set(),
      workspace: true,
      clusters: new Set(),
    }
    if (pkg.private)
      node.private = true
    packages.set(node.spec, node)
    return {
      pkg,
      node,
    }
  })

  function normalizeNode(raw: PnpmPackageNode, aliasName: string, aliasFilepath?: string): PackageNodeRaw {
    // Resolve workspace package version
    let version = raw.version
    if (version.includes(':')) {
      const workspaceMapping = workspacePackages.find(i => i.pkg.path === raw.path)
      if (workspaceMapping)
        version = workspaceMapping.node.version
    }

    const spec = `${aliasName}@${version}`

    const node = packages.get(spec) || {
      spec,
      name: aliasName,
      resolvedName: aliasName !== raw.from
        ? raw.from
        : undefined,
      version,
      filepath: aliasFilepath || raw.path,
      dependencies: new Set(),
      clusters: new Set(),
    }
    return node
  }

  function traverse(
    raw: PnpmPackageNode,
    aliasName: string,
    level: number,
    clusters: Iterable<string>,
    /** `node_modules` directory holding the symlink the parent resolved this package through */
    parentNmDir: string,
  ): PackageNodeRaw {
    // An `npm:` alias is installed as a symlink named after the alias, sitting
    // next to the parent's other dependencies. Prefer that path so the node
    // points at the alias rather than at the shared real directory - but only
    // when it actually exists, as hoisted layouts place it elsewhere.
    let aliasFilepath: string | undefined
    if (aliasName !== raw.from) {
      const candidate = join(parentNmDir, aliasName)
      if (fs.existsSync(candidate))
        aliasFilepath = candidate
    }
    const node = normalizeNode(raw, aliasName, aliasFilepath)

    if (!node.workspace) {
      for (const cluster of clusters) {
        node.clusters.add(cluster)
      }
    }

    if (!node.workspace && level === 1) {
      const catalogs = Object.entries(catalogsMap)
        .filter(([_, catalog]) => catalog?.[node.name])
        .map(([name]) => name)
      for (const catalog of catalogs) {
        node.clusters.add(`catalog:${catalog}`)
      }
    }

    // Filter out node
    if (options.traverseFilter?.(node) === false)
      return node

    if (packages.has(node.spec))
      return node

    packages.set(node.spec, node)

    if (options.dependenciesFilter?.(node) !== false) {
      // Determine the node_modules directory where this package's
      // direct dependencies' alias symlinks would reside.
      const nmDir = resolveDependenciesNodeModulesDir(raw.path)
      for (const [depName, dep] of Object.entries(raw.dependencies || {})) {
        const resolvedDep = traverse(dep, depName, level + 1, clusters, nmDir)
        node.dependencies.add(resolvedDep.spec)
      }
    }

    return node
  }

  // Traverse deps
  for (const { pkg, node } of workspacePackages) {
    for (const [depName, dep] of Object.entries(pkg.dependencies || {})) {
      const result = traverse(dep, depName, 1, [CLUSTER_DEP_PROD], join(node.filepath, 'node_modules'))
      node.dependencies.add(result.spec)
    }
    for (const [depName, dep] of Object.entries(pkg.devDependencies || {})) {
      const result = traverse(dep, depName, 1, [CLUSTER_DEP_DEV], join(node.filepath, 'node_modules'))
      node.dependencies.add(result.spec)
    }
  }

  return packages
}

export async function listPackageDependencies(
  options: ListPackageDependenciesOptions,
): Promise<ListPackageDependenciesRawResult> {
  const root = await resolveRoot(options) || options.cwd
  const [modulesManifest, workspaceYaml] = await Promise.all([
    readPnpmModulesYaml(root),
    readPnpmWorkspaceYaml(root),
  ])
  const catalogsMap = extractCatalogs(workspaceYaml)

  const [packages, packageManagerVersion] = await Promise.all([
    tryListPnpmDependenciesFromLockfile(options, root, catalogsMap, modulesManifest, workspaceYaml)
      .then(fast => fast ?? listPnpmPackagesFromCli(options, root, catalogsMap)),
    getPnpmVersion(options, root, modulesManifest),
  ])

  return {
    root,
    packageManager: 'pnpm',
    packageManagerVersion,
    packages,
    catalogs: catalogsMap,
  }
}
