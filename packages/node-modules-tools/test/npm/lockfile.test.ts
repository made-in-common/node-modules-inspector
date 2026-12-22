import { execSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { listNpmPackagesFromCli, listPackageDependencies as listNpmRaw } from '../../src/agents/npm/list'
import {
  getNpmVersionFromDisk,
  resolveNpmRootFromDisk,
  tryListNpmDependenciesFromLockfile,
} from '../../src/agents/npm/lockfile'

function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nmi-npm-lockfile-'))
  return fn(dir).finally(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })
}

describe('npm lockfile fast path', () => {
  it('resolves root and npm version from disk', async () => {
    await withTempDir(async (dir) => {
      const sub = path.join(dir, 'src/nested')
      fs.mkdirSync(sub, { recursive: true })
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
        name: 'npm-disk-test',
        version: '1.0.0',
        packageManager: 'npm@10.9.2+sha512.1234',
      }))

      expect(resolveNpmRootFromDisk({ cwd: sub, depth: 25, monorepo: false })).toBe(dir)
      expect(await getNpmVersionFromDisk({ cwd: sub, depth: 25, monorepo: false }, dir)).toBe('10.9.2')
    })
  })

  it('parses node_modules/.package-lock.json v3 with prod, dev, optional, scoped, nested, aliases, and workspaces', async () => {
    await withTempDir(async (dir) => {
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
        name: 'npm-mono',
        version: '1.0.0',
        private: true,
        packageManager: 'npm@10.8.0',
        workspaces: ['packages/*'],
        dependencies: {
          '@scope/prod-a': '^1.0.0',
          'my-alias': 'npm:real-lib@^2.0.0',
        },
        devDependencies: {
          'dev-tool': '^3.0.0',
        },
      }))
      fs.mkdirSync(path.join(dir, 'packages/ws-a'), { recursive: true })
      fs.writeFileSync(path.join(dir, 'packages/ws-a/package.json'), JSON.stringify({
        name: 'ws-a',
        version: '0.1.0',
        dependencies: {
          '@scope/prod-a': '^1.0.0',
        },
      }))
      fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true })
      fs.writeFileSync(path.join(dir, 'node_modules/.package-lock.json'), JSON.stringify({
        name: 'npm-mono',
        version: '1.0.0',
        lockfileVersion: 3,
        packages: {
          'packages/ws-a': {
            version: '0.1.0',
            dependencies: {
              '@scope/prod-a': '^1.0.0',
            },
          },
          'node_modules/ws-a': {
            resolved: 'packages/ws-a',
            link: true,
          },
          'node_modules/@scope/prod-a': {
            version: '1.0.0',
            dependencies: {
              'shared-dep': '^1.0.0',
            },
            optionalDependencies: {
              'opt-leaf': '^1.0.0',
            },
          },
          'node_modules/@scope/prod-a/node_modules/shared-dep': {
            version: '1.2.0',
          },
          'node_modules/shared-dep': {
            version: '2.0.0',
            dev: true,
          },
          'node_modules/opt-leaf': {
            version: '1.0.0',
            optional: true,
          },
          'node_modules/my-alias': {
            name: 'real-lib',
            version: '2.1.0',
          },
          'node_modules/dev-tool': {
            version: '3.0.0',
            dev: true,
            dependencies: {
              'shared-dep': '^2.0.0',
            },
          },
          'node_modules/extraneous-pkg': {
            version: '9.9.9',
            extraneous: true,
          },
        },
      }))

      const res = await listNpmRaw({ cwd: dir, depth: 25, monorepo: true })
      expect(res.packageManager).toBe('npm')
      expect(res.packageManagerVersion).toBe('10.8.0')
      expect(res.packages.has('extraneous-pkg@9.9.9')).toBe(false)

      const root = res.packages.get('npm-mono@1.0.0')
      expect(root?.workspace).toBe(true)
      expect(root?.private).toBe(true)
      expect(root?.dependencies.has('@scope/prod-a@1.0.0')).toBe(true)
      expect(root?.dependencies.has('real-lib@2.1.0')).toBe(true)
      expect(root?.dependencies.has('dev-tool@3.0.0')).toBe(true)

      const ws = res.packages.get('ws-a@0.1.0')
      expect(ws?.workspace).toBe(true)
      expect(ws?.dependencies.has('@scope/prod-a@1.0.0')).toBe(true)

      // Nested node_modules shadows root hoisted version
      const prodA = res.packages.get('@scope/prod-a@1.0.0')
      expect(prodA?.clusters.has('dep:prod')).toBe(true)
      expect(prodA?.dependencies.has('shared-dep@1.2.0')).toBe(true)
      expect(prodA?.dependencies.has('opt-leaf@1.0.0')).toBe(true)

      const devTool = res.packages.get('dev-tool@3.0.0')
      expect(devTool?.clusters.has('dep:dev')).toBe(true)
      expect(devTool?.dependencies.has('shared-dep@2.0.0')).toBe(true)

      const aliased = res.packages.get('real-lib@2.1.0')
      expect(aliased?.filepath).toBe(path.join(dir, 'node_modules/my-alias'))
    })
  })

  it('matches npm query CLI path on an npm-installed project', { timeout: 20000 }, async () => {
    await withTempDir(async (dir) => {
      // Build local tarball packages so npm installs real non-link node_modules entries offline
      const makePkg = (name: string, version: string, extra: Record<string, unknown> = {}) => {
        const pkgDir = path.join(dir, '_src', name)
        fs.mkdirSync(pkgDir, { recursive: true })
        fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name, version, ...extra }, null, 2))
        const tgz = execSync('npm pack --silent', { cwd: pkgDir, encoding: 'utf8' }).trim()
        return path.join(pkgDir, tgz)
      }

      const leafTgz = makePkg('leaf-pkg', '1.0.0')
      const prodTgz = makePkg('prod-pkg', '1.2.0', { dependencies: { 'leaf-pkg': `file:${leafTgz}` } })
      const devTgz = makePkg('dev-pkg', '2.0.0')

      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
        name: 'parity-npm-app',
        version: '1.0.0',
        private: true,
        dependencies: {
          'prod-pkg': `file:${prodTgz}`,
        },
        devDependencies: {
          'dev-pkg': `file:${devTgz}`,
        },
      }, null, 2))

      execSync('npm install --offline --no-audit --no-fund', { cwd: dir, stdio: 'pipe' })
      expect(fs.existsSync(path.join(dir, 'node_modules/.package-lock.json'))).toBe(true)

      const opts = { cwd: dir, depth: 25, monorepo: false }
      const fast = await tryListNpmDependenciesFromLockfile(opts, dir)
      const cli = await listNpmPackagesFromCli(opts, dir)

      expect(fast).not.toBeNull()
      expect(Array.from(fast!.keys()).sort()).toEqual(Array.from(cli.keys()).sort())
      for (const [spec, cliNode] of cli) {
        const fastNode = fast!.get(spec)!
        expect(fastNode.name).toBe(cliNode.name)
        expect(fastNode.version).toBe(cliNode.version)
        expect(fastNode.filepath).toBe(cliNode.filepath)
        expect(fastNode.workspace).toBe(cliNode.workspace)
        expect(Array.from(fastNode.dependencies).sort()).toEqual(Array.from(cliNode.dependencies).sort())
        expect(Array.from(fastNode.clusters).sort()).toEqual(Array.from(cliNode.clusters).sort())
      }
    })
  })

  it('returns null (triggers CLI fallback) when hidden lockfile is absent, v1, or has complex workspace globs', async () => {
    await withTempDir(async (dir) => {
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'fb-app', version: '1.0.0' }))
      fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true })

      // 1. Missing node_modules/.package-lock.json
      expect(await tryListNpmDependenciesFromLockfile({ cwd: dir, depth: 25, monorepo: false }, dir)).toBeNull()

      // 2. Unsupported lockfileVersion: 1
      fs.writeFileSync(path.join(dir, 'node_modules/.package-lock.json'), JSON.stringify({
        lockfileVersion: 1,
        dependencies: {},
      }))
      expect(await tryListNpmDependenciesFromLockfile({ cwd: dir, depth: 25, monorepo: false }, dir)).toBeNull()

      // 3. Complex recursive workspace glob
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
        name: 'fb-app',
        version: '1.0.0',
        workspaces: ['packages/**'],
      }))
      fs.writeFileSync(path.join(dir, 'node_modules/.package-lock.json'), JSON.stringify({
        lockfileVersion: 3,
        packages: {},
      }))
      expect(await tryListNpmDependenciesFromLockfile({ cwd: dir, depth: 25, monorepo: true }, dir)).toBeNull()
    })
  })
})
