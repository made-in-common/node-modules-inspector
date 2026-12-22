import type { NpmMeta } from 'node-modules-tools'
import { createStorage } from 'unstorage'
import driverMemory from 'unstorage/drivers/memory'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { addPackagesNpmVulnerabilityMeta, VULNERABILITY_CACHE_TTL } from './vulnerable-info'

function createJsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('addPackagesNpmVulnerabilityMeta', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('does not retry per-package for safe packages absent from bulk response', async () => {
    const storageNpmMeta = createStorage<NpmMeta>({
      driver: driverMemory(),
    })
    const specs: string[] = []
    for (let i = 0; i < 150; i++) {
      const spec = `safe-pkg-${i}@1.0.0`
      specs.push(spec)
      await storageNpmMeta.setItem(spec, { publishedAt: 1700000000000 })
    }

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => createJsonResponse({}))
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await addPackagesNpmVulnerabilityMeta(specs, { storageNpmMeta })

    // 150 packages at batch size 100 => 2 POST requests, zero per-package retries
    expect(fetchSpy).toHaveBeenCalledTimes(2)
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('sends unmangled scoped package names and matches scoped advisories', async () => {
    const storageNpmMeta = createStorage<NpmMeta>({
      driver: driverMemory(),
    })
    const scopedSpec = '@babel/traverse@7.20.0'
    const unscopedSpec = 'lodash@4.17.20'
    await storageNpmMeta.setItem(scopedSpec, { publishedAt: 1700000000000 })
    await storageNpmMeta.setItem(unscopedSpec, { publishedAt: 1700000000000 })

    let sentBody: Record<string, string[]> | undefined
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      sentBody = JSON.parse(String(init?.body))
      return createJsonResponse({
        '@babel/traverse': [
          {
            id: '1',
            url: 'https://github.com/advisories/GHSA-low',
            title: 'Lower severity issue',
            severity: 'low',
            vulnerable_versions: '<7.23.2',
            cwe: [],
            cvss: {},
          },
          {
            id: '2',
            url: 'https://github.com/advisories/GHSA-critical',
            title: 'Arbitrary code execution',
            severity: 'critical',
            vulnerable_versions: '<7.23.2',
            cwe: [],
            cvss: {},
          },
        ],
      })
    })

    await addPackagesNpmVulnerabilityMeta([scopedSpec, unscopedSpec], { storageNpmMeta })

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(sentBody).toEqual({
      '@babel/traverse': ['7.20.0'],
      'lodash': ['4.17.20'],
    })

    const scopedMeta = await storageNpmMeta.getItem(scopedSpec)
    expect(scopedMeta?.vulnerability).toEqual({
      title: 'Arbitrary code execution',
      url: 'https://github.com/advisories/GHSA-critical',
      level: 'critical',
    })

    const unscopedMeta = await storageNpmMeta.getItem(unscopedSpec)
    expect(unscopedMeta?.vulnerability).toBeUndefined()
  })

  it('caches both vulnerable and safe results within TTL and refetches after TTL expiry', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))

    const storageNpmMeta = createStorage<NpmMeta>({
      driver: driverMemory(),
    })
    await storageNpmMeta.setItem('vuln@1.0.0', { publishedAt: 1700000000000 })
    await storageNpmMeta.setItem('safe@1.0.0', { publishedAt: 1700000000000 })

    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(createJsonResponse({
        vuln: [
          {
            id: '1',
            url: 'https://github.com/advisories/GHSA-1',
            title: 'Vuln 1',
            severity: 'high',
            vulnerable_versions: '<2.0.0',
            cwe: [],
            cvss: {},
          },
        ],
      }))
      .mockResolvedValueOnce(createJsonResponse({}))

    await addPackagesNpmVulnerabilityMeta(['vuln@1.0.0', 'safe@1.0.0'], { storageNpmMeta })
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect((await storageNpmMeta.getItem('vuln@1.0.0'))?.vulnerability?.level).toBe('high')

    // Second run within TTL: zero HTTP requests
    await addPackagesNpmVulnerabilityMeta(['vuln@1.0.0', 'safe@1.0.0'], { storageNpmMeta })
    expect(fetchSpy).toHaveBeenCalledTimes(1)

    // Advance past TTL: refetches and clears withdrawn vulnerability
    vi.advanceTimersByTime(VULNERABILITY_CACHE_TTL + 1000)
    await addPackagesNpmVulnerabilityMeta(['vuln@1.0.0', 'safe@1.0.0'], { storageNpmMeta })
    expect(fetchSpy).toHaveBeenCalledTimes(2)
    expect((await storageNpmMeta.getItem('vuln@1.0.0'))?.vulnerability).toBeUndefined()
  })

  it('retries individual specs only when a batch request fails and awaits storage writes', async () => {
    const storageNpmMeta = createStorage<NpmMeta>({
      driver: driverMemory(),
    })
    await storageNpmMeta.setItem('a@1.0.0', { publishedAt: 1700000000000 })
    await storageNpmMeta.setItem('b@1.0.0', { publishedAt: 1700000000000 })

    let callCount = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      callCount++
      const body = JSON.parse(String(init?.body)) as Record<string, string[]>
      // Fail the initial batch of 2, succeed on single-spec retries
      if (Object.keys(body).length > 1)
        return new Response('Internal Server Error', { status: 500 })
      if ('a' in body) {
        return createJsonResponse({
          a: [
            {
              id: '1',
              url: 'https://github.com/advisories/GHSA-a',
              title: 'Issue A',
              severity: 'moderate',
              vulnerable_versions: '<2.0.0',
              cwe: [],
              cvss: {},
            },
          ],
        })
      }
      return createJsonResponse({})
    })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    // Slow down setItem to prove addPackagesNpmVulnerabilityMeta awaits writes
    const origSetItem = storageNpmMeta.setItem.bind(storageNpmMeta)
    let writesCompleted = 0
    storageNpmMeta.setItem = (async (key: string, value: NpmMeta) => {
      await new Promise(resolve => setTimeout(resolve, 20))
      await origSetItem(key, value)
      writesCompleted++
    }) as typeof storageNpmMeta.setItem

    await addPackagesNpmVulnerabilityMeta(['a@1.0.0', 'b@1.0.0'], { storageNpmMeta })

    // 1 failed batch + 2 single-spec retries
    expect(callCount).toBe(3)
    expect(writesCompleted).toBe(2)
    expect(warnSpy).not.toHaveBeenCalled()
    expect((await storageNpmMeta.getItem('a@1.0.0'))?.vulnerability?.title).toBe('Issue A')
  })

  it('does not repeat HTTP requests when storage.setItem rejects', async () => {
    const storageNpmMeta = createStorage<NpmMeta>({
      driver: driverMemory(),
    })
    await storageNpmMeta.setItem('a@1.0.0', { publishedAt: 1700000000000 })
    await storageNpmMeta.setItem('b@1.0.0', { publishedAt: 1700000000000 })

    storageNpmMeta.setItem = (async () => {
      throw new Error('QuotaExceededError')
    }) as typeof storageNpmMeta.setItem

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(createJsonResponse({}))
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await addPackagesNpmVulnerabilityMeta(['a@1.0.0', 'b@1.0.0'], { storageNpmMeta })

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('skips caching and preserves existing vulnerability when advisory evaluation throws', async () => {
    const storageNpmMeta = createStorage<NpmMeta>({
      driver: driverMemory(),
    })
    const existingVuln = {
      title: 'Existing advisory',
      url: 'https://github.com/advisories/GHSA-existing',
      level: 'high' as const,
    }
    await storageNpmMeta.setItem('pkg@1.0.0', {
      publishedAt: 1700000000000,
      vulnerability: existingVuln,
    })

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => createJsonResponse({
      pkg: [
        {
          id: '1',
          url: 'https://github.com/advisories/GHSA-bad',
          title: 'Malformed payload',
          severity: 'critical',
          vulnerable_versions: null,
          cwe: [],
          cvss: {},
        },
      ],
    }))

    await addPackagesNpmVulnerabilityMeta(['pkg@1.0.0'], { storageNpmMeta })
    expect(fetchSpy).toHaveBeenCalledTimes(1)

    const stored = await storageNpmMeta.getItem('pkg@1.0.0') as NpmMeta & { vulnerabilityCheckedAt?: number }
    expect(stored.vulnerability).toEqual(existingVuln)
    expect(stored.vulnerabilityCheckedAt).toBeUndefined()

    // Because it was not stamped as checked, a subsequent run re-checks it
    await addPackagesNpmVulnerabilityMeta(['pkg@1.0.0'], { storageNpmMeta })
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })
})
