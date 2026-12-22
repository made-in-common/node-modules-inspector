import type { NpmMeta, NpmMetaLatest, PackageNode, PublintMessage } from 'node-modules-tools'
import type { NodeModulesInspectorPayload } from '#shared/types'
import { ref, shallowRef, toRaw } from 'vue'
import { isNpmMetaLatestValid } from '#shared/utils'
import { getBackend } from '../backends'
import { filters, filtersDefault } from './filters'
import { settings } from './settings'

export const rawPayload = shallowRef<NodeModulesInspectorPayload | null>(null)
export const rawReferencePayload = shallowRef<NodeModulesInspectorPayload | null>(null)
export const rawNpmMeta = shallowRef<Map<string, NpmMeta | null>>(new Map())
export const rawNpmMetaLatest = shallowRef<Map<string, NpmMetaLatest | null>>(new Map())
export const rawPublintMessages = ref<Map<string, readonly PublintMessage[] | null>>(new Map())

export async function fetchData(force = false, propagateError = false) {
  rawPayload.value = null
  const backend = getBackend()
  try {
    const data = await backend.functions.getPayload(force)

    Object.freeze(data)
    for (const pkg of data.packages.values())
      Object.freeze(pkg)

    rawPayload.value = data

    Object.assign(settings.value, structuredClone(toRaw(data.config?.defaultSettings || {})))
    Object.assign(filters.state, structuredClone(toRaw(filtersDefault.value)))

    const promises: Promise<void>[] = []

    const npmMetaSpecs: string[] = []
    const npmMetaLatestNameSet = new Set<string>()
    for (const [spec, pkg] of data.packages.entries()) {
      if (pkg.private || pkg.workspace)
        continue
      if (!pkg.resolved.npmMeta?.publishedAt)
        npmMetaSpecs.push(spec)
      if (!isNpmMetaLatestValid(pkg.resolved.npmMetaLatest))
        npmMetaLatestNameSet.add(pkg.name)
    }
    const npmMetaLatestNames = Array.from(npmMetaLatestNameSet)

    if (backend.functions.getPackagesNpmMeta && npmMetaSpecs.length) {
      promises.push(backend.functions.getPackagesNpmMeta(npmMetaSpecs)
        .then((result) => {
          if (result?.size) {
            const next = new Map(rawNpmMeta.value)
            for (const [spec, meta] of result.entries())
              next.set(spec, Object.freeze(meta))
            rawNpmMeta.value = next
          }
        }))
    }

    if (backend.functions.getPackagesNpmMetaLatest && npmMetaLatestNames.length) {
      promises.push(backend.functions.getPackagesNpmMetaLatest(npmMetaLatestNames)
        .then((result) => {
          if (result?.size) {
            const next = new Map(rawNpmMetaLatest.value)
            for (const [spec, meta] of result.entries())
              next.set(spec, Object.freeze(meta))
            rawNpmMetaLatest.value = next
          }
        }))
    }

    await Promise.all(promises)

    return rawPayload.value
  }
  catch (err) {
    if (propagateError) {
      throw err
    }
    else {
      console.error(err)
      if (backend)
        backend.connectionError.value = err
      rawPayload.value = null
      return null
    }
  }
}

const _fetchPublintPromise = new Map<string, Promise<PublintMessage[] | null>>()
export async function fetchPublintMessages(pkg: PackageNode) {
  if (!rawPayload.value?.config?.publint)
    return null
  if (rawPublintMessages.value?.has(pkg.spec))
    return rawPublintMessages.value.get(pkg.spec) || null
  if (!_fetchPublintPromise.has(pkg.spec)) {
    const promise = _fetchPublintMessages(pkg)
    _fetchPublintPromise.set(pkg.spec, promise)
  }
  return _fetchPublintPromise.get(pkg.spec)
}

async function _fetchPublintMessages(pkg: PackageNode): Promise<PublintMessage[] | null> {
  const backend = getBackend()
  if (pkg.filepath && backend.functions.getPublint) {
    const result = await backend.functions.getPublint({
      private: pkg.private,
      workspace: pkg.workspace,
      spec: pkg.spec,
      filepath: pkg.filepath,
    })
    rawPublintMessages.value.set(pkg.spec, result
      ? Object.freeze(result)
      : null)
    return result
  }
  return null
}
