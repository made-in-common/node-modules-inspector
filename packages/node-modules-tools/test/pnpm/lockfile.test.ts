import fs from 'node:fs'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { join, normalize } from 'pathe'
import { describe, expect, it } from 'vitest'
import { getCatalogs, listPnpmPackagesFromCli, listPackageDependencies as listPnpmRaw } from '../../src/agents/pnpm/list'
import {
  depPathToFilename,
  getPnpmVersionFromDisk,
  parseDepPathNameVersion,
  readPnpmModulesYaml,
  readPnpmWorkspaceYaml,
  refToRelative,
  resolvePnpmRootFromDisk,
  tryListPnpmDependenciesFromLockfile,
} from '../../src/agents/pnpm/lockfile'

const REPO_ROOT = normalize(fileURLToPath(new URL('../../../..', import.meta.url))).replace(/\/$/, '')
const WITH_INSTALLED_DEPS_FIXTURE = normalize(fileURLToPath(new URL('./fixtures/with-installed-deps', import.meta.url))).replace(/\/$/, '')

function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = normalize(fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), 'nmi-pnpm-lockfile-'))))
  return fn(dir).finally(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })
}

describe('pnpm lockfile helpers', () => {
  it('encodes virtual store filenames matching pnpm depPathToFilename', () => {
    expect(depPathToFilename('debug@4.3.4')).toBe('debug@4.3.4')
    expect(depPathToFilename('@antfu/utils@9.3.0')).toBe('@antfu+utils@9.3.0')
    expect(depPathToFilename('/@scope/pkg@1.0.0(vue@3.5.0)')).toBe('@scope+pkg@1.0.0_vue@3.5.0')
    // Uppercase package names are hashed with 32-char sha256 suffix
    const upper = depPathToFilename('JSONStream@1.3.5')
    expect(upper).toMatch(/^JSONStream@1\.3\.5_[0-9a-f]{32}$/)
    // Long depPaths exceeding maxLength are truncated + 32-char sha256 suffix
    const longPath = `@antfu/eslint-config@9.5.1(${Array.from({ length: 10 }, (_, i) => `peer-${i}@1.0.0`).join(')(')})`
    const encoded = depPathToFilename(longPath, 120)
    expect(encoded.length).toBe(120)
    expect(encoded).toMatch(/_[0-9a-f]{32}$/)
  })

  it('parses refs and aliases via refToRelative and parseDepPathNameVersion', () => {
    expect(refToRelative('4.3.4', 'debug')).toBe('debug@4.3.4')
    expect(refToRelative('nuxt-nightly@5.0.0-alpha(vite@8.0.0)', 'nuxt')).toBe('nuxt-nightly@5.0.0-alpha(vite@8.0.0)')
    expect(refToRelative('@nuxt/cli-nightly@4.0.0', '@nuxt/cli')).toBe('@nuxt/cli-nightly@4.0.0')
    expect(refToRelative('9.5.1(@types/node@22.0.0)', '@antfu/eslint-config')).toBe('@antfu/eslint-config@9.5.1(@types/node@22.0.0)')
    expect(refToRelative('/debug@4.3.4', 'debug')).toBe('debug@4.3.4')
    expect(refToRelative('link:packages/a', 'a')).toBeNull()

    expect(parseDepPathNameVersion('debug@4.3.4')).toEqual({ name: 'debug', version: '4.3.4' })
    expect(parseDepPathNameVersion('@scope/pkg@1.2.3(vue@3.5.0)(ts@6.0.0)')).toEqual({ name: '@scope/pkg', version: '1.2.3' })
    expect(parseDepPathNameVersion('foo@2.0.0(patch_hash=abc123)(peer@1.0.0)')).toEqual({ name: 'foo', version: '2.0.0' })
  })

  it('resolves root and pnpm version from disk without spawning CLI', async () => {
    const root = resolvePnpmRootFromDisk({ cwd: REPO_ROOT, depth: 25, monorepo: true })
    expect(root).toBe(REPO_ROOT)

    const subdirRoot = resolvePnpmRootFromDisk({
      cwd: join(REPO_ROOT, 'packages/node-modules-tools'),
      depth: 25,
      monorepo: true,
    })
    expect(subdirRoot).toBe(REPO_ROOT)

    const ignoredWorkspaceRoot = resolvePnpmRootFromDisk({
      cwd: WITH_INSTALLED_DEPS_FIXTURE,
      depth: 25,
      monorepo: false,
      workspace: false,
    })
    expect(ignoredWorkspaceRoot).toBe(WITH_INSTALLED_DEPS_FIXTURE)

    const modulesManifest = await readPnpmModulesYaml(REPO_ROOT)
    const version = await getPnpmVersionFromDisk({ cwd: REPO_ROOT, depth: 25, monorepo: true }, REPO_ROOT, modulesManifest)
    expect(version).toMatch(/^\d+\.\d+\.\d+/)

    await withTempDir(async (dir) => {
      fs.writeFileSync(join(dir, 'package.json'), JSON.stringify({
        name: 'ver-test',
        packageManager: 'pnpm@9.15.4+sha512.abcdef',
      }))
      const fromPkg = await getPnpmVersionFromDisk({ cwd: dir, depth: 1, monorepo: false }, dir, null)
      expect(fromPkg).toBe('9.15.4')
    })
  })
})

describe('pnpm direct lockfile fast path', () => {
  it('matches CLI path on with-installed-deps fixture', { timeout: 15000 }, async () => {
    const opts = {
      cwd: WITH_INSTALLED_DEPS_FIXTURE,
      depth: 25,
      monorepo: false,
      workspace: false,
    }
    const fast = await listPnpmRaw(opts)
    const catalogs = await getCatalogs(fast.root)
    const cli = await listPnpmPackagesFromCli(opts, fast.root, catalogs)

    expect(Array.from(fast.packages.keys()).sort()).toEqual(Array.from(cli.keys()).sort())
    for (const [spec, cliNode] of cli) {
      const fastNode = fast.packages.get(spec)!
      expect(fastNode.name).toBe(cliNode.name)
      expect(fastNode.version).toBe(cliNode.version)
      expect(normalize(fastNode.filepath)).toBe(normalize(cliNode.filepath))
      expect(fastNode.workspace).toBe(cliNode.workspace)
      expect(fastNode.private).toBe(cliNode.private)
      expect(Array.from(fastNode.dependencies).sort()).toEqual(Array.from(cliNode.dependencies).sort())
      expect(Array.from(fastNode.clusters).sort()).toEqual(Array.from(cliNode.clusters).sort())
    }
  })

  it('matches CLI path on this monorepo (depth: 0 and depth: 25)', { timeout: 30000 }, async () => {
    // depth: 0 — exact 1:1 parity on all direct dependencies & workspaces
    const opts0 = { cwd: REPO_ROOT, depth: 0, monorepo: true }
    const fast0 = await listPnpmRaw(opts0)
    const catalogs = await getCatalogs(fast0.root)
    const cli0 = await listPnpmPackagesFromCli(opts0, fast0.root, catalogs)

    expect(Array.from(fast0.packages.keys()).sort()).toEqual(Array.from(cli0.keys()).sort())
    for (const [spec, cliNode] of cli0) {
      const fastNode = fast0.packages.get(spec)!
      expect(fastNode.name).toBe(cliNode.name)
      expect(fastNode.version).toBe(cliNode.version)
      expect(fastNode.resolvedName).toBe(cliNode.resolvedName)
      expect(normalize(fastNode.filepath)).toBe(normalize(cliNode.filepath))
      expect(fastNode.workspace).toBe(cliNode.workspace)
      expect(fastNode.private).toBe(cliNode.private)
      expect(Array.from(fastNode.dependencies).sort()).toEqual(Array.from(cliNode.dependencies).sort())
      expect(Array.from(fastNode.clusters).sort()).toEqual(Array.from(cliNode.clusters).sort())
    }

    // depth: 25 — every CLI package/edge/alias/filepath/cluster must match in fast path
    // (fast path may additionally include subtrees that pnpm ls v12 elided via `deduped: true`)
    const optsFull = { cwd: REPO_ROOT, depth: 25, monorepo: true }
    const fastFull = await listPnpmRaw(optsFull)
    const cliFull = await listPnpmPackagesFromCli(optsFull, fastFull.root, catalogs)

    expect(fastFull.packages.size).toBeGreaterThanOrEqual(cliFull.size)
    for (const [spec, cliNode] of cliFull) {
      const fastNode = fastFull.packages.get(spec)
      expect(fastNode, `missing spec ${spec}`).toBeDefined()
      expect(fastNode!.name).toBe(cliNode.name)
      expect(fastNode!.version).toBe(cliNode.version)
      expect(fastNode!.resolvedName).toBe(cliNode.resolvedName)
      expect(normalize(fastNode!.filepath)).toBe(normalize(cliNode.filepath))
      expect(fastNode!.workspace).toBe(cliNode.workspace)
      expect(fastNode!.private).toBe(cliNode.private)
      expect(Array.from(fastNode!.clusters).sort()).toEqual(Array.from(cliNode.clusters).sort())
      for (const dep of cliNode.dependencies)
        expect(fastNode!.dependencies.has(dep), `${spec} missing dep ${dep}`).toBe(true)
    }

    // Verify npm: aliases are preserved with resolvedName & alias symlink filepath
    const nuxtNode0 = Array.from(fast0.packages.values()).find(p => p.name === 'nuxt')
    expect(nuxtNode0).toBeDefined()
    expect(nuxtNode0!.resolvedName).toBe('nuxt-nightly')
    expect(nuxtNode0!.filepath).toBe(join(REPO_ROOT, 'node_modules/nuxt'))

    const nuxtNode = Array.from(fastFull.packages.values()).find(p => p.name === 'nuxt')
    expect(nuxtNode).toBeDefined()
    expect(nuxtNode!.resolvedName).toBe('nuxt-nightly')
    expect(nuxtNode!.filepath).toBe(cliFull.get(nuxtNode!.spec)!.filepath)
    expect(nuxtNode!.filepath.endsWith('/node_modules/nuxt')).toBe(true)
  })

  it('supports lockfile v6, multi-doc v9, hoisted layout, aliases, workspaces, and optional deps', async () => {
    // 1. Lockfile v6 single-package repo with scoped dep, npm: alias, and optional dep
    await withTempDir(async (dir) => {
      fs.writeFileSync(join(dir, 'package.json'), JSON.stringify({
        name: 'v6-app',
        version: '1.2.3',
        private: true,
      }))
      fs.mkdirSync(join(dir, 'node_modules/.pnpm'), { recursive: true })
      fs.mkdirSync(join(dir, 'node_modules/my-alias'), { recursive: true })
      fs.writeFileSync(join(dir, 'pnpm-lock.yaml'), [
        'lockfileVersion: \'6.0\'',
        'dependencies:',
        '  \'@scope/a\':',
        '    specifier: ^1.0.0',
        '    version: 1.0.0',
        '  my-alias:',
        '    specifier: npm:real-pkg@^2.0.0',
        '    version: /real-pkg@2.0.0',
        'packages:',
        '  /@scope/a@1.0.0:',
        '    optionalDependencies:',
        '      opt-b: 0.5.0',
        '  /opt-b@0.5.0:',
        '    optional: true',
        '  /real-pkg@2.0.0: {}',
      ].join('\n'))

      const result = await tryListPnpmDependenciesFromLockfile(
        { cwd: dir, depth: 25, monorepo: false },
        dir,
        {},
        null,
        null,
      )
      expect(result).not.toBeNull()
      expect(result!.get('v6-app@1.2.3')?.workspace).toBe(true)
      expect(result!.get('v6-app@1.2.3')?.private).toBe(true)
      expect(result!.get('@scope/a@1.0.0')?.dependencies.has('opt-b@0.5.0')).toBe(true)
      const aliasNode = result!.get('my-alias@2.0.0')
      expect(aliasNode?.resolvedName).toBe('real-pkg')
      expect(aliasNode?.filepath).toBe(join(dir, 'node_modules/my-alias'))
    })

    // 2. Multi-document pnpm v12 lockfile with hoisted layout and monorepo workspace links
    await withTempDir(async (dir) => {
      fs.writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'mono-root', version: '1.0.0', private: true }))
      fs.mkdirSync(join(dir, 'packages/pkg-a'), { recursive: true })
      fs.writeFileSync(join(dir, 'packages/pkg-a/package.json'), JSON.stringify({ name: 'pkg-a', version: '2.0.0' }))
      fs.mkdirSync(join(dir, 'node_modules/tiny-dep'), { recursive: true })
      fs.writeFileSync(join(dir, 'node_modules/.modules.yaml'), JSON.stringify({
        packageManager: 'pnpm@12.0.0',
        nodeLinker: 'hoisted',
      }))
      fs.writeFileSync(join(dir, 'pnpm-lock.yaml'), [
        '---',
        'lockfileVersion: \'9.0\'',
        'importers:',
        '  .:',
        '    packageManagerDependencies:',
        '      pnpm:',
        '        specifier: 12.0.0',
        '        version: 12.0.0',
        '---',
        'lockfileVersion: \'9.0\'',
        'importers:',
        '  .:',
        '    dependencies:',
        '      pkg-a:',
        '        specifier: workspace:*',
        '        version: link:packages/pkg-a',
        '  packages/pkg-a:',
        '    dependencies:',
        '      tiny-dep:',
        '        specifier: ^1.0.0',
        '        version: 1.0.0',
        'packages:',
        '  tiny-dep@1.0.0: {}',
        'snapshots:',
        '  tiny-dep@1.0.0: {}',
      ].join('\n'))

      const modules = await readPnpmModulesYaml(dir)
      const result = await tryListPnpmDependenciesFromLockfile(
        { cwd: dir, depth: 25, monorepo: true },
        dir,
        {},
        modules,
        null,
      )
      expect(result).not.toBeNull()
      expect(result!.get('mono-root@1.0.0')?.dependencies.has('pkg-a@2.0.0')).toBe(true)
      expect(result!.get('pkg-a@2.0.0')?.workspace).toBe(true)
      expect(result!.get('pkg-a@2.0.0')?.dependencies.has('tiny-dep@1.0.0')).toBe(true)
      expect(result!.get('tiny-dep@1.0.0')?.filepath).toBe(join(dir, 'node_modules/tiny-dep'))
    })
  })

  it('returns null (triggers CLI fallback) when lockfile is absent, unsupported, or workspace config is unsupported', async () => {
    await withTempDir(async (dir) => {
      fs.writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fallback-app', version: '1.0.0' }))
      fs.mkdirSync(join(dir, 'node_modules/.pnpm'), { recursive: true })

      // 1. Missing pnpm-lock.yaml
      expect(await tryListPnpmDependenciesFromLockfile(
        { cwd: dir, depth: 25, monorepo: false },
        dir,
        {},
        null,
        null,
      )).toBeNull()

      // 2. Unsupported lockfile version < v6
      fs.writeFileSync(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 5.4\ndependencies: {}\n')
      expect(await tryListPnpmDependenciesFromLockfile(
        { cwd: dir, depth: 25, monorepo: false },
        dir,
        {},
        null,
        null,
      )).toBeNull()

      // 3. Unsupported workspace config (`sharedWorkspaceLockfile: false`)
      fs.writeFileSync(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: \'9.0\'\nimporters:\n  .: {}\n')
      fs.writeFileSync(join(dir, 'pnpm-workspace.yaml'), 'sharedWorkspaceLockfile: false\n')
      const wsYaml = await readPnpmWorkspaceYaml(dir)
      expect(await tryListPnpmDependenciesFromLockfile(
        { cwd: dir, depth: 25, monorepo: true },
        dir,
        {},
        null,
        wsYaml,
      )).toBeNull()
    })
  })
})
