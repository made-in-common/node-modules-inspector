import type { ListPackageDependenciesOptions, ListPackageDependenciesResult } from './types'
import { getPackageManager } from './agent-entry/detect'
import { listPackageDependenciesRaw } from './agent-entry/list'
import { populateRawResult } from './graph'
import { resolvePackageSync } from './resolve'

export async function listPackageDependencies(
  options: ListPackageDependenciesOptions,
): Promise<ListPackageDependenciesResult> {
  const packageManager = await getPackageManager(options)
  const raw = await listPackageDependenciesRaw(packageManager, options)
  // Must resolve each package's manifest (which detects peer-dependency
  // edges) before `populateRawResult`, so peer edges can be excluded from
  // `flatDependencies` / depth traversal.
  for (const pkg of raw.packages.values())
    resolvePackageSync(packageManager, pkg, options)
  return populateRawResult(raw) as ListPackageDependenciesResult
}
