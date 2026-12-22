import type { ListPackageDependenciesOptions, PackageNode, PublintMessage } from 'node-modules-tools'
import type { Storage, StorageValue } from 'unstorage'
import type { ListPackagesNpmMetaLatestOptions, ListPackagesNpmMetaOptions, NodeModulesInspectorConfig, NodeModulesInspectorPayload } from '../../shared/types'
import process from 'node:process'
import c from 'ansis'
import { hash as getHash } from 'devframe/utils/hash'
import { constructPackageFilters, getSupplyChainScore, listPackageDependencies } from 'node-modules-tools'
import pLimit from 'p-limit'
import { loadConfig } from 'unconfig'
import { normalizeKey } from 'unstorage'
import { isNpmMetaLatestValid } from '../../shared/utils'
import {
  getPackagesNpmMeta as _getPackagesNpmMeta,
  getPackagesNpmMetaLatest as _getPackagesNpmMetaLatest,
} from '../../shared/version-info'
import { MARK_CHECK, MARK_NODE } from '../constants'

const CACHE_INDEX_KEY = '__cache-index__.json'

function createBatchedStorage<T extends StorageValue>(backing: Storage<T>) {
  let data: Map<string, T> | null = null
  let loadPromise: Promise<Map<string, T>> | null = null
  let flushPromise: Promise<void> | null = null
  const dirtyKeys = new Set<string>()
  const deletedKeys = new Set<string>()
  const isDirty = () => dirtyKeys.size > 0 || deletedKeys.size > 0

  async function _load(): Promise<Map<string, T>> {
    const map = new Map<string, T>()
    try {
      const raw = await backing.getItem(CACHE_INDEX_KEY) as unknown
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const [k, v] of Object.entries(raw as Record<string, T>)) {
          if (v && typeof v === 'object')
            map.set(normalizeKey(k), v)
        }
        data = map
        return map
      }
    }
    catch {
      // Corrupt or unreadable index — fall through to legacy migration / empty cache
    }

    // One-time migration from legacy per-file cache entries (if any exist)
    try {
      const keys = await backing.keys()
      const legacyKeys = keys.filter(k => k !== CACHE_INDEX_KEY)
      if (legacyKeys.length) {
        const limit = pLimit(64)
        await Promise.all(legacyKeys.map(key => limit(async () => {
          try {
            const item = await backing.getItem(key) as T | null
            if (item && typeof item === 'object') {
              const normalized = normalizeKey(key)
              map.set(normalized, item)
              dirtyKeys.add(normalized)
            }
          }
          catch {
            // Skip corrupt individual legacy entry
          }
        })))
      }
    }
    catch {
      // Ignore unreadable cache directory
    }

    data = map
    if (isDirty())
      await flush()
    return map
  }

  function ensureLoaded(): Promise<Map<string, T>> {
    if (data)
      return Promise.resolve(data)
    if (!loadPromise) {
      loadPromise = _load().finally(() => {
        loadPromise = null
      })
    }
    return loadPromise
  }

  async function flush(): Promise<void> {
    if (flushPromise) {
      await flushPromise
      return flush()
    }
    if (!isDirty() || !data)
      return

    const pendingDirty = new Map<string, T>()
    for (const k of dirtyKeys) {
      const v = data.get(k)
      if (v !== undefined)
        pendingDirty.set(k, v)
    }
    const pendingDeleted = new Set(deletedKeys)
    dirtyKeys.clear()
    deletedKeys.clear()

    let writeFailed = false
    flushPromise = (async () => {
      try {
        const merged: Record<string, T> = {}
        try {
          const raw = await backing.getItem(CACHE_INDEX_KEY) as unknown
          if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
            for (const [k, v] of Object.entries(raw as Record<string, T>)) {
              if (v && typeof v === 'object')
                merged[normalizeKey(k)] = v
            }
          }
        }
        catch {
          // Corrupt or unreadable existing index; fall back to local state
        }

        if (!Object.keys(merged).length && data) {
          for (const [k, v] of data)
            merged[k] = v
        }

        for (const k of pendingDeleted)
          delete merged[k]
        for (const [k, v] of pendingDirty)
          merged[k] = v

        await backing.setItem(CACHE_INDEX_KEY, merged as unknown as T)
      }
      catch {
        // Cache write failure is non-fatal (e.g. read-only filesystem); retry on next flush
        writeFailed = true
        for (const k of pendingDirty.keys()) {
          if (!deletedKeys.has(k))
            dirtyKeys.add(k)
        }
        for (const k of pendingDeleted) {
          if (!dirtyKeys.has(k))
            deletedKeys.add(k)
        }
      }
      finally {
        flushPromise = null
      }
    })()
    await flushPromise
    if (!writeFailed && isDirty())
      await flush()
  }

  function invalidate(): void {
    if (!isDirty() && !flushPromise)
      data = null
  }

  async function keys() {
    return Array.from((await ensureLoaded()).keys())
  }
  async function hasItem(key: string) {
    return (await ensureLoaded()).has(normalizeKey(key))
  }
  async function getItem(key: string) {
    return (await ensureLoaded()).get(normalizeKey(key)) ?? null
  }
  async function setItem(key: string, value: T) {
    const normalized = normalizeKey(key)
    ;(await ensureLoaded()).set(normalized, value)
    deletedKeys.delete(normalized)
    dirtyKeys.add(normalized)
  }
  async function removeItem(key: string) {
    const normalized = normalizeKey(key)
    if ((await ensureLoaded()).delete(normalized)) {
      dirtyKeys.delete(normalized)
      deletedKeys.add(normalized)
    }
  }

  const storage = {
    ...backing,
    keys,
    getKeys: keys,
    hasItem,
    has: hasItem,
    getItem,
    get: getItem,
    setItem,
    set: setItem,
    removeItem,
    remove: removeItem,
    del: removeItem,
  } as Storage<T>

  return {
    storage,
    ensureLoaded,
    flush,
    invalidate,
  }
}

export interface CreateInspectorRpcHandlersOptions extends
  Partial<ListPackageDependenciesOptions>,
  ListPackagesNpmMetaOptions,
  ListPackagesNpmMetaLatestOptions {
  mode: 'dev' | 'build'
  storagePublint?: Storage<PublintMessage[]>
  configFile?: string
  /** Route progress logs to stderr (keeps stdout clean for JSON/MCP). */
  quiet?: boolean
  /** Set to `false` to skip npm meta fetching and hydration even if enabled in config. */
  fetchNpmMeta?: boolean
  /** Set to `false` to skip npm meta latest fetching and hydration even if enabled in config. */
  fetchNpmMetaLatest?: boolean
  /** Set to `false` to skip publint even if enabled in config. */
  publint?: boolean
}

export interface InspectorRpcHandlers {
  getPayload: (force?: boolean) => Promise<NodeModulesInspectorPayload>
  getPackagesNpmMeta: (specs: string[]) => Promise<Map<string, import('node-modules-tools').NpmMeta | null>>
  getPackagesNpmMetaLatest: (pkgNames: string[]) => Promise<Map<string, import('node-modules-tools').NpmMetaLatest | null>>
  getPublint: (pkg: Pick<PackageNode, 'private' | 'workspace' | 'spec' | 'filepath'>) => Promise<PublintMessage[] | null>
}

export function createInspectorRpcHandlers(options: CreateInspectorRpcHandlersOptions): InspectorRpcHandlers {
  const log = options.quiet
    ? (msg: string) => process.stderr.write(`${msg}\n`)
    : (msg: string) => console.log(msg)

  const npmMetaCache = createBatchedStorage(options.storageNpmMeta)
  const npmMetaLatestCache = createBatchedStorage(options.storageNpmMetaLatest)

  let _config: Promise<NodeModulesInspectorConfig> | null = null
  let _payload: Promise<NodeModulesInspectorPayload> | null = null

  async function getConfig(force = false) {
    if (force)
      _config = null
    if (!_config)
      _config = _getConfig()
    return _config
  }

  async function _getConfig() {
    const result = await loadConfig<NodeModulesInspectorConfig>({
      cwd: options.cwd,
      sources: [
        {
          files: options.configFile || 'node-modules-inspector.config',
        },
      ],
      defaults: {
        fetchNpmMeta: true,
        publint: false,
      },
      merge: true,
    })
    if (result.sources.length)
      log(c.green`${MARK_CHECK} Config loaded from ${result.sources.join(', ')}`)
    return result.config
  }

  async function getPackagesNpmMeta(specs: string[], verbose = true) {
    const config = await getConfig()
    if (!config.fetchNpmMeta)
      return new Map()
    if (verbose)
      log(c.cyan`${MARK_NODE} Fetching npm meta for ${specs.length} packages...`)
    const result = await _getPackagesNpmMeta(specs, { storageNpmMeta: npmMetaCache.storage })
    await npmMetaCache.flush()
    if (verbose)
      log(c.green`${MARK_CHECK} npm meta fetched for ${specs.length} packages`)
    return result
  }

  async function getPackagesNpmMetaLatest(pkgNames: string[], verbose = true) {
    const config = await getConfig()
    if (!config.fetchNpmMeta)
      return new Map()
    if (verbose)
      log(c.cyan`${MARK_NODE} Fetching npm meta latest for ${pkgNames.length} packages...`)
    const result = await _getPackagesNpmMetaLatest(pkgNames, { storageNpmMetaLatest: npmMetaLatestCache.storage })
    await npmMetaLatestCache.flush()
    if (verbose)
      log(c.green`${MARK_CHECK} npm meta latest fetched for ${pkgNames.length} packages`)
    return result
  }

  async function getPublint(pkg: Pick<PackageNode, 'private' | 'workspace' | 'spec' | 'filepath'>, verbose = true) {
    if (pkg.workspace || pkg.private || !pkg.filepath)
      return null
    if (verbose)
      log(c.cyan`${MARK_NODE} Running publint for ${pkg.spec}...`)
    try {
      let result = await options.storagePublint?.getItem(pkg.spec) || undefined
      const { publint } = await import('publint')
      if (!result) {
        result = await publint({
          pack: false,
          pkgDir: pkg.filepath,
          strict: false,
        }).then(r => r.messages) || []
        await options.storagePublint?.setItem(pkg.spec, result)
      }
      if (verbose)
        log(c.green`${MARK_CHECK} Publint for ${pkg.spec} finished with ${result.length} messages`)
      return result
    }
    catch (e) {
      console.error(c.red`${MARK_NODE} Failed to run publint for ${pkg.spec}`)
      console.error(e)
      return null
    }
  }

  function getPayload(force?: boolean) {
    if (force) {
      _config = null
      _payload = null
      npmMetaCache.invalidate()
      npmMetaLatestCache.invalidate()
    }
    if (!_payload)
      _payload = _getPayload()
    return _payload
  }

  async function _getPayload() {
    const config = await getConfig()
    const excludeFilter = constructPackageFilters(config.excludePackages || [], 'some')
    const depsFilter = constructPackageFilters(config.excludeDependenciesOf || [], 'some')
    log(c.cyan`${MARK_NODE} Reading node_modules...`)
    const result = await listPackageDependencies({
      cwd: process.cwd(),
      depth: 8,
      monorepo: true,
      ...options,
      traverseFilter(node) {
        return !excludeFilter(node)
      },
      dependenciesFilter(node) {
        return !depsFilter(node)
      },
    })

    const hash = getHash([
      ...result.packages.keys(),
    ].sort())

    const buildTasks: (Promise<void>)[] = []

    const shouldRunPublint = options.mode === 'build' && !!config.publint && options.publint !== false
    const shouldFetchNpmMeta = options.mode === 'build' && !!config.fetchNpmMeta && options.fetchNpmMeta !== false
    const shouldFetchNpmMetaLatest = options.mode === 'build' && !!config.fetchNpmMeta && options.fetchNpmMetaLatest !== false

    if (shouldRunPublint) {
      buildTasks.push((async () => {
        log(c.cyan`${MARK_NODE} Running publint...`)
        const limit = pLimit(20)
        await Promise.all([
          ...result.packages.values(),
        ]
          .map(pkg => limit(async () => {
            pkg.resolved.publint ||= await getPublint(pkg, false)
          })))
        log(c.green`${MARK_CHECK} Publint finished`)
      })())
    }

    if (shouldFetchNpmMeta || shouldFetchNpmMetaLatest) {
      buildTasks.push((async () => {
        log(c.cyan`${MARK_NODE} Fetching npm meta...`)
        try {
          const tasks: Promise<unknown>[] = []
          if (shouldFetchNpmMeta)
            tasks.push(getPackagesNpmMeta(Array.from(result.packages.keys()), false))
          if (shouldFetchNpmMetaLatest)
            tasks.push(getPackagesNpmMetaLatest(Array.from(new Set(Array.from(result.packages.values()).map(x => x.name))), false))
          await Promise.allSettled(tasks)
        }
        catch (e) {
          console.error(c.red`${MARK_NODE} Failed to fetch npm meta`)
          console.error(e)
        }
        log(c.green`${MARK_CHECK} npm meta fetched`)
      })())
    }

    await Promise.all(buildTasks)

    const [npmMetaMap, npmMetaLatestMap] = await Promise.all([
      options.fetchNpmMeta !== false
        ? npmMetaCache.ensureLoaded()
        : null,
      options.fetchNpmMetaLatest !== false
        ? npmMetaLatestCache.ensureLoaded()
        : null,
    ])

    if (npmMetaMap || npmMetaLatestMap) {
      for (const pkg of result.packages.values()) {
        const meta = npmMetaMap?.get(normalizeKey(pkg.spec))
        if (meta) {
          pkg.resolved.npmMeta = {
            ...meta,
            supplyChainScore: getSupplyChainScore(meta),
          }
        }

        const metaLatest = npmMetaLatestMap?.get(normalizeKey(pkg.name))
        if (metaLatest && isNpmMetaLatestValid(metaLatest)) {
          pkg.resolved.npmMetaLatest = {
            ...metaLatest,
            supplyChainScore: getSupplyChainScore(metaLatest),
          }
        }
      }
    }

    log(c.green`${MARK_CHECK} node_modules read finished`)

    const payload: NodeModulesInspectorPayload = {
      hash,
      timestamp: Date.now(),
      ...result,
      config,
    }
    if (config.onPayloadReady) {
      log(c.cyan`${MARK_NODE} Running config hook...`)
      await config.onPayloadReady(payload)
      log(c.green`${MARK_CHECK} Config hook finished`)
    }
    return payload
  }

  return {
    getPayload,
    getPackagesNpmMeta,
    getPackagesNpmMetaLatest,
    getPublint,
  }
}
