import type { AgentName } from 'package-manager-detector'
import type { PackageJson } from 'pkg-types'
import type { BaseOptions, PackageNode, PackageNodeRaw } from './types'
import { readFileSync } from 'node:fs'
import { join } from 'pathe'
import { resolvePackageJsonFields } from './resolve-json'
import { getPackageInstallSizeSync } from './size'

function nameFromSpec(spec: string): string {
  const atIndex = spec.lastIndexOf('@')
  return atIndex > 0 ? spec.slice(0, atIndex) : spec
}

/**
 * Mark which of `pkg.dependencies` are satisfied via a `peerDependencies`
 * requirement, by cross-referencing the package's own manifest against its
 * already-resolved dependency specs.
 *
 * Must run (as part of {@link resolvePackage}) before {@link populateRawResult},
 * which reads `peerDependencies` to exclude peer edges from `flatDependencies` /
 * `depth` traversal.
 */
function resolvePeerDependencies(pkg: PackageNodeRaw, packageJson: PackageJson): void {
  const peerDeps = packageJson.peerDependencies
  if (!peerDeps || pkg.dependencies.size === 0)
    return

  for (const dep of pkg.dependencies) {
    if (!Object.hasOwn(peerDeps, nameFromSpec(dep)))
      continue
    pkg.peerDependencies ||= new Set()
    pkg.peerDependencies.add(dep)
  }
}

export function resolvePackageSync(
  _packageManager: AgentName,
  pkg: PackageNodeRaw,
  _options: BaseOptions,
): PackageNode {
  const _pkg = pkg as unknown as PackageNode
  if (_pkg.resolved)
    return _pkg

  let content: string | undefined
  if (pkg.filepath) {
    const path = join(pkg.filepath, 'package.json')
    try {
      // In cases like optional dependencies, the package might not be installed.
      content = readFileSync(path, 'utf-8')
    }
    catch (err: any) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR' && err?.code !== 'ELOOP')
        throw err
    }
  }

  if (content !== undefined) {
    const json = JSON.parse(stripBomTag(content)) as PackageJson

    resolvePeerDependencies(pkg, json)

    _pkg.resolved = {
      ...resolvePackageJsonFields(json),
      installSize: getPackageInstallSizeSync(_pkg),
    }
  }
  else {
    _pkg.filepath = ''
    _pkg.resolved = {
      module: 'unknown',
      packageJson: {},
    }
  }
  return _pkg
}

/**
 * Analyze a package node, and return a resolved package node.
 * This function mutates the input package node.
 *
 * - Set `module` to the resolved module type (cjs, esm, dual, faux, none).
 */
export async function resolvePackage(
  packageManager: AgentName,
  pkg: PackageNodeRaw,
  options: BaseOptions,
): Promise<PackageNode> {
  return resolvePackageSync(packageManager, pkg, options)
}

// strip UTF-8 BOM
// copied from https://github.com/vitejs/vite/blob/90f1420430d7eff45c1e00a300fb0edd972ee0df/packages/vite/src/node/utils.ts#L1322
function stripBomTag(content: string): string {
  // eslint-disable-next-line unicorn/number-literal-case
  if (content.charCodeAt(0) === 0xfeff) {
    return content.slice(1)
  }

  return content
}
