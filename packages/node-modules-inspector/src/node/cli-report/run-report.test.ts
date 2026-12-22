import type { NodeModulesInspectorPayload } from '../../shared/types'
import process from 'node:process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { createInspectorRpcHandlersMock } = vi.hoisted(() => ({
  createInspectorRpcHandlersMock: vi.fn(),
}))

vi.mock('../rpc/handlers', () => ({
  createInspectorRpcHandlers: createInspectorRpcHandlersMock,
}))

const { runReport } = await import('./run-report')

function createEmptyPayload(): NodeModulesInspectorPayload {
  return {
    root: '/tmp/project',
    packageManager: 'pnpm',
    packages: new Map(),
    hash: 'abc',
    timestamp: Date.now(),
  }
}

describe('runReport network & mode selection', () => {
  beforeEach(() => {
    createInspectorRpcHandlersMock.mockReturnValue({
      getPayload: vi.fn(async () => createEmptyPayload()),
    })
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    createInspectorRpcHandlersMock.mockReset()
  })

  it('skips npm metadata and publint fetching for duplicates report', async () => {
    await runReport({
      type: 'duplicates',
      root: '/tmp/project',
      depth: 8,
      json: true,
    })

    expect(createInspectorRpcHandlersMock).toHaveBeenCalledWith(expect.objectContaining({
      mode: 'dev',
      fetchNpmMeta: false,
      fetchNpmMetaLatest: false,
      publint: false,
    }))
  })

  it('skips npm metadata and publint fetching for sizes report', async () => {
    await runReport({
      type: 'sizes',
      root: '/tmp/project',
      depth: 8,
      json: true,
    })

    expect(createInspectorRpcHandlersMock).toHaveBeenCalledWith(expect.objectContaining({
      mode: 'dev',
      fetchNpmMeta: false,
      fetchNpmMetaLatest: false,
      publint: false,
    }))
  })

  it('only fetches what maintainers report options actually require', async () => {
    // Human-readable maintainers with default latestOnly + includePublint: skips npmMeta (publishedAt unused)
    await runReport({
      type: 'maintainers',
      root: '/tmp/project',
      depth: 8,
      json: false,
      sort: 'depth',
      latestOnly: true,
      includePublint: true,
    })
    expect(createInspectorRpcHandlersMock).toHaveBeenLastCalledWith(expect.objectContaining({
      mode: 'build',
      fetchNpmMeta: false,
      fetchNpmMetaLatest: true,
      publint: true,
    }))

    // JSON maintainers or sort=latest requires npmMeta for latestReleasedAt
    await runReport({
      type: 'maintainers',
      root: '/tmp/project',
      depth: 8,
      json: true,
      sort: 'depth',
      latestOnly: false,
      includePublint: false,
    })
    expect(createInspectorRpcHandlersMock).toHaveBeenLastCalledWith(expect.objectContaining({
      mode: 'build',
      fetchNpmMeta: true,
      fetchNpmMetaLatest: false,
      publint: false,
    }))

    // Maintainers with all network/publint features disabled runs in dev mode
    await runReport({
      type: 'maintainers',
      root: '/tmp/project',
      depth: 8,
      json: false,
      sort: 'depth',
      latestOnly: false,
      includePublint: false,
    })
    expect(createInspectorRpcHandlersMock).toHaveBeenLastCalledWith(expect.objectContaining({
      mode: 'dev',
      fetchNpmMeta: false,
      fetchNpmMetaLatest: false,
      publint: false,
    }))
  })
})
