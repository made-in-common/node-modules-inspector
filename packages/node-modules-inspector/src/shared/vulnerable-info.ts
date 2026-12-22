import type { AuditLevelString, NpmMeta } from 'node-modules-tools'
import type { ListPackagesNpmMetaOptions } from './types'
import pLimit from 'p-limit'
import { satisfies } from 'verkit'

interface AuditReport {
  id: string
  url: string
  title: string
  severity: AuditLevelString
  vulnerable_versions: string
  cwe: string[]
  cvss: any
}

interface ResolvedVulnerability {
  name: string
  title: string
  version: string
  url: string
  level: AuditLevelString
}

interface CachedNpmMeta extends NpmMeta {
  vulnerabilityCheckedAt?: number
}

const AuditLevel: Record<AuditLevelString, number> = {
  low: 1,
  moderate: 2,
  high: 3,
  critical: 4,
}

const UNKNOWN_VULNERABILITY = Symbol('unknown-vulnerability')
type VulnerabilityCheckResult = ResolvedVulnerability | null | typeof UNKNOWN_VULNERABILITY

const HOUR = 1000 * 60 * 60
export const VULNERABILITY_CACHE_TTL = 24 * HOUR

const registry = 'https://registry.npmjs.org'

async function getVulnerabilitiesBatch(dependencies: string[]): Promise<VulnerabilityCheckResult[]> {
  const payload = new Map<string, Set<string>>()
  const dependencyInfo: ({ name: string, version: string } | null)[] = []

  for (const dependency of dependencies) {
    const versionIndex = dependency.indexOf('@', 1)
    const name = versionIndex > 0
      ? dependency.slice(0, versionIndex)
      : ''
    const version = versionIndex > 0
      ? dependency.slice(versionIndex + 1)
      : ''
    if (!name || !version) {
      dependencyInfo.push(null)
      continue
    }
    dependencyInfo.push({ name, version })
    let versions = payload.get(name)
    if (!versions) {
      versions = new Set()
      payload.set(name, versions)
    }
    versions.add(version)
  }

  if (!payload.size)
    return dependencies.map(() => null)

  const body: Record<string, string[]> = {}
  for (const [depName, versions] of payload)
    body[depName] = Array.from(versions)

  const result = await fetch(`${registry}/-/npm/v1/security/advisories/bulk`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })
  if (!result.ok) {
    throw new Error(`Failed to fetch vulnerabilities: ${result.status} ${result.statusText}`)
  }

  const report = (await result.json()) as Record<string, AuditReport[]>
  return dependencyInfo.map((info) => {
    if (!info)
      return null
    const advisories = report[info.name]
    if (!advisories?.length)
      return null

    let highestVulnerability: ResolvedVulnerability | null = null
    for (const vulnerability of advisories) {
      if (typeof vulnerability?.vulnerable_versions !== 'string')
        return UNKNOWN_VULNERABILITY
      let isVulnerable = false
      try {
        isVulnerable = satisfies(info.version, vulnerability.vulnerable_versions)
      }
      catch {
        return UNKNOWN_VULNERABILITY
      }
      const level = AuditLevel[vulnerability.severity]
      if (isVulnerable && level && (!highestVulnerability || level > AuditLevel[highestVulnerability.level])) {
        highestVulnerability = {
          name: info.name,
          version: info.version,
          title: vulnerability.title,
          url: vulnerability.url,
          level: vulnerability.severity,
        }
      }
    }
    return highestVulnerability
  })
}

async function fetchBatch(
  specs: string[],
  onResult: (spec: string, result: VulnerabilityCheckResult) => void | Promise<void>,
) {
  const failedSpecs = new Set<string>()
  if (!specs.length)
    return { failed: failedSpecs }

  const promises: Promise<void>[] = []
  const BATCH_SIZE = 100
  const limit = pLimit(10)

  for (let i = 0; i < specs.length; i += BATCH_SIZE) {
    const queue = specs.slice(i, i + BATCH_SIZE)
    promises.push(limit(async () => {
      let results: VulnerabilityCheckResult[]
      try {
        results = await getVulnerabilitiesBatch(queue)
      }
      catch {
        for (const spec of queue)
          failedSpecs.add(spec)
        return
      }
      await Promise.allSettled(queue.map((spec, idx) => onResult(spec, results[idx] ?? null)))
    }))
  }

  await Promise.all(promises)

  // Retry only specs whose batch request actually failed
  if (failedSpecs.size) {
    await Promise.all(
      Array.from(failedSpecs).map(spec => limit(async () => {
        let results: VulnerabilityCheckResult[]
        try {
          results = await getVulnerabilitiesBatch([spec])
        }
        catch {
          // Keep in failedSpecs
          return
        }
        failedSpecs.delete(spec)
        await Promise.allSettled([
          onResult(spec, results[0] ?? null),
        ])
      })),
    )
  }

  return {
    failed: failedSpecs,
  }
}

export async function addPackagesNpmVulnerabilityMeta(
  packages: string[],
  options: ListPackagesNpmMetaOptions,
  existingMap?: Map<string, NpmMeta>,
) {
  const { storageNpmMeta: storage } = options
  if (!packages.length)
    return

  const now = Date.now()
  const uniqueSpecs = Array.from(new Set(packages))
  const metaBySpec = new Map<string, CachedNpmMeta>()
  const toCheck: string[] = []

  await Promise.all(uniqueSpecs.map(async (spec) => {
    const existing = (existingMap?.get(spec) ?? await storage.getItem(spec)) as CachedNpmMeta | null
    if (!existing)
      return
    metaBySpec.set(spec, existing)
    if (!existing.vulnerabilityCheckedAt || now - existing.vulnerabilityCheckedAt >= VULNERABILITY_CACHE_TTL) {
      toCheck.push(spec)
    }
  }))

  if (!toCheck.length)
    return

  const { failed } = await fetchBatch(toCheck, async (spec, r) => {
    if (r === UNKNOWN_VULNERABILITY)
      return
    const oldMeta = metaBySpec.get(spec)
    if (!oldMeta)
      return
    const meta: CachedNpmMeta = {
      ...oldMeta,
      vulnerabilityCheckedAt: Date.now(),
    }
    if (r) {
      meta.vulnerability = {
        title: r.title,
        url: r.url,
        level: r.level,
      }
    }
    else {
      delete meta.vulnerability
    }
    existingMap?.set(spec, meta)
    await storage.setItem(spec, meta)
  })

  if (failed.size) {
    console.warn('Failed to get npm vulnerability meta for:', [...failed])
  }
}
