import type { FileCategory, PackageNodeRaw } from '../src/types'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, it } from 'vitest'
import { resolvePackage } from '../src/resolve'
import { getPackageInstallSize, guessFileCategory } from '../src/size'

/**
 * Reference implementation matching the original regex-based `guessFileCategory`
 * to verify 100% categorization parity across diverse paths and edge cases.
 */
function referenceGuessFileCategory(file: string): FileCategory {
  const parts = file.split(/\/|\\/g)
  const dirs = parts.slice(0, -1)
  const base = parts.at(-1)!

  if (dirs.some(d => d.match(/^(?:test|tests|__tests__)$/)))
    return 'test'
  if (dirs.some(d => d.match(/^\.\w/)) || base.startsWith('.'))
    return 'other'
  if (dirs.some(d => d.match(/^(?:bin|binary)$/)))
    return 'bin'

  if (/\.(?:test|tests|spec|specs)\.\w+$/i.test(base))
    return 'test'
  if (/\.map$/i.test(base))
    return 'map'
  if (/\.d(?:\.\w+)?\.[cm]?tsx?$/i.test(base))
    return 'dts'
  if (/\.exe$/i.test(base))
    return 'bin'
  if (/\.(?:css|scss|sass|less)$/i.test(base))
    return 'css'
  if (/\.(?:json[c5]?|ya?ml)$/i.test(base))
    return 'json'
  if (/\.html?$/i.test(base))
    return 'html'
  if (/\.[cm]?jsx?$/i.test(base))
    return 'js'
  if (/\.[cm]?tsx?$/i.test(base))
    return 'ts'
  if (/\.(?:vue|svelte|astro)$/i.test(base))
    return 'comp'
  if (/\.(?:png|jpe?g|gif|svg)$/i.test(base))
    return 'image'
  if (/\.(?:md|txt|mdx|markdown|rst)$/i.test(base))
    return 'doc'
  if (/\.(?:wasm|wat)$/i.test(base))
    return 'wasm'
  if (/\.flow$/i.test(base))
    return 'flow'
  if (/\.(?:ttf|otf|woff2?)$/i.test(base))
    return 'font'
  return 'other'
}

function createPkg(overrides: Partial<PackageNodeRaw> = {}): PackageNodeRaw {
  return {
    name: 'example',
    version: '1.0.0',
    spec: 'example@1.0.0',
    filepath: '',
    dependencies: new Set(),
    clusters: new Set(),
    ...overrides,
  }
}

describe('guessFileCategory', () => {
  const samplePaths = [
    // JS / TS / DTS
    'index.js',
    'index.jsx',
    'index.cjs',
    'index.cjsx',
    'index.mjs',
    'index.mjsx',
    'INDEX.MJS',
    'index.ts',
    'index.tsx',
    'index.cts',
    'index.ctsx',
    'index.mts',
    'index.mtsx',
    'INDEX.TSX',
    'index.d.ts',
    'index.d.tsx',
    'index.d.mts',
    'index.d.mtsx',
    'index.d.cts',
    'index.d.ctsx',
    'index.D.TS',
    'types/foo.d.vue.ts',
    'types/foo.d.node.mts',
    'types/foo.d.foo-bar.ts',
    'd.ts',
    'a..d.ts',
    '.d.ts',
    // Maps & bin
    'dist/index.js.map',
    'dist/index.MAP',
    'cli.exe',
    'CLI.EXE',
    // Styles, JSON, HTML, components, assets, docs, wasm, flow, fonts
    'style.css',
    'style.scss',
    'style.sass',
    'style.less',
    'package.json',
    'tsconfig.jsonc',
    'config.json5',
    'config.yml',
    'config.yaml',
    'index.htm',
    'index.html',
    'App.vue',
    'App.svelte',
    'Page.astro',
    'logo.png',
    'photo.jpg',
    'photo.jpeg',
    'anim.gif',
    'icon.svg',
    'README.md',
    'NOTES.txt',
    'guide.mdx',
    'doc.markdown',
    'doc.rst',
    'mod.wasm',
    'mod.wat',
    'index.js.flow',
    'font.ttf',
    'font.otf',
    'font.woff',
    'font.woff2',
    // Test / spec filenames
    'foo.test.js',
    'foo.tests.ts',
    'foo.spec.mjs',
    'foo.specs.cjs',
    'foo.SPEC.TSX',
    'foo.spec.map',
    'foo.test.d.ts',
    'foo.test.a-b',
    'foo.test.',
    'test.js',
    'spec.ts',
    // Directory rules & precedence (POSIX + Windows)
    'test/index.js',
    'tests/nested/util.ts',
    '__tests__/widget.vue',
    'src/__tests__/a.css',
    'bin/test/cli.js',
    '.hidden/test/cli.js',
    'test/.eslintrc',
    'test/bin/tool.js',
    '.hidden/index.js',
    '.hidden/bin/cli.js',
    'a/.cache/data.json',
    '.1/index.js',
    '._/index.js',
    './index.js',
    '../index.js',
    '.-foo/index.js',
    '.gitignore',
    '.npmignore',
    'bin/.hidden',
    'bin/cli.js',
    'bin/cli',
    'binary/runner',
    'src/bin/tool.test.js',
    'sub\\bin\\tool.js',
    'sub\\__tests__\\a.js',
    'sub\\.hidden\\a.js',
    // Case-sensitive directory names
    'Test/index.js',
    'Tests/index.ts',
    'BIN/index.js',
    'Binary/index.js',
    // Non-ASCII case-folding edge cases (Kelvin sign U+212A must not fold to ASCII 'k')
    'foo.test.\u212A',
    'note.mar\u212Adown',
    'x.d.\u212A.ts',
    'foo.test.K',
    'note.marKdown',
    // Edge cases
    '',
    'LICENSE',
    'README',
    'test',
    'test/',
    'a//b.js',
    'foo.unknown',
    'foo.',
  ]

  it('matches reference regex implementation on all sample paths', () => {
    for (const filePath of samplePaths) {
      expect(guessFileCategory(filePath), filePath).toBe(referenceGuessFileCategory(filePath))
    }
  })
})

describe('getPackageInstallSize', () => {
  const tempDirs: string[] = []

  function makeTempDir() {
    const dir = mkdtempSync(join(tmpdir(), 'nmt-size-test-'))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0))
      rmSync(dir, { recursive: true, force: true })
  })

  it('skips workspace, virtual, protocol, and incomplete packages', async () => {
    const dir = makeTempDir()
    writeFileSync(join(dir, 'index.js'), 'export default 1\n')

    expect(await getPackageInstallSize(createPkg({ filepath: dir, workspace: true }))).toBeUndefined()
    expect(await getPackageInstallSize(createPkg({ filepath: dir, name: '#root' }))).toBeUndefined()
    expect(await getPackageInstallSize(createPkg({ filepath: dir, version: 'file:../a' }))).toBeUndefined()
    expect(await getPackageInstallSize(createPkg({ filepath: dir, version: 'link:../a' }))).toBeUndefined()
    expect(await getPackageInstallSize(createPkg({ filepath: dir, version: 'workspace:*' }))).toBeUndefined()
    expect(await getPackageInstallSize(createPkg({ filepath: '' }))).toBeUndefined()
    expect(await getPackageInstallSize(createPkg({ filepath: dir, name: '' }))).toBeUndefined()
    expect(await getPackageInstallSize(createPkg({ filepath: dir, version: '' }))).toBeUndefined()
  })

  it('handles empty directories', async () => {
    const dir = makeTempDir()
    const size = await getPackageInstallSize(createPkg({ filepath: dir }))
    expect(size).toEqual({ bytes: 0, categories: {} })
  })

  it('categorizes files and skips nested node_modules and dot directories', async () => {
    const dir = makeTempDir()
    writeFileSync(join(dir, 'package.json'), '{"name":"example"}') // 18 bytes, json
    writeFileSync(join(dir, 'index.mjs'), 'export const x = 1') // 18 bytes, js
    writeFileSync(join(dir, 'index.d.ts'), 'export const x: number') // 22 bytes, dts
    writeFileSync(join(dir, '.npmignore'), 'test\n') // 5 bytes, other

    mkdirSync(join(dir, 'bin'))
    writeFileSync(join(dir, 'bin', 'cli.js'), '#!/usr/bin/env node') // 19 bytes, bin
    writeFileSync(join(dir, 'bin', '.hidden'), 'abc') // 3 bytes, other (dotfile beats bin)

    mkdirSync(join(dir, 'test'))
    writeFileSync(join(dir, 'test', 'unit.js'), 'ok') // 2 bytes, test
    writeFileSync(join(dir, 'test', '.env'), 'k=v') // 3 bytes, test (test dir beats dotfile)

    mkdirSync(join(dir, 'bin', 'test'), { recursive: true })
    writeFileSync(join(dir, 'bin', 'test', 'a.js'), '1234') // 4 bytes, test (test dir beats bin)

    // Must be skipped
    mkdirSync(join(dir, 'node_modules', 'nested'), { recursive: true })
    writeFileSync(join(dir, 'node_modules', 'nested', 'big.js'), 'x'.repeat(1000))
    mkdirSync(join(dir, '.hidden-dir'))
    writeFileSync(join(dir, '.hidden-dir', 'secret.js'), 'y'.repeat(500))

    const size = await getPackageInstallSize(createPkg({ filepath: dir }))
    expect(size).toEqual({
      bytes: 18 + 18 + 22 + 5 + 19 + 3 + 2 + 3 + 4,
      categories: {
        json: { bytes: 18, count: 1 },
        js: { bytes: 18, count: 1 },
        dts: { bytes: 22, count: 1 },
        other: { bytes: 8, count: 2 },
        bin: { bytes: 19, count: 1 },
        test: { bytes: 9, count: 3 },
      },
    })
  })

  it('skips file symlinks, directory symlinks, broken symlinks, and symlink cycles', async () => {
    const dir = makeTempDir()
    const externalDir = makeTempDir()
    writeFileSync(join(dir, 'index.js'), 'hello') // 5 bytes
    writeFileSync(join(externalDir, 'ext.js'), 'x'.repeat(200))

    symlinkSync(join(externalDir, 'ext.js'), join(dir, 'linked-file.js'))
    symlinkSync(externalDir, join(dir, 'linked-dir'))
    symlinkSync(join(dir, 'does-not-exist.js'), join(dir, 'broken-link.js'))
    symlinkSync(dir, join(dir, 'self-cycle'))

    const size = await getPackageInstallSize(createPkg({ filepath: dir }))
    expect(size).toEqual({
      bytes: 5,
      categories: {
        js: { bytes: 5, count: 1 },
      },
    })
  })

  it.skipIf(process.platform === 'win32')('preserves category rules for literal backslashes on POSIX', async () => {
    const dir = makeTempDir()
    writeFileSync(join(dir, 'test\\index.js'), 'abcd') // 4 bytes, test
    mkdirSync(join(dir, 'sub\\bin'))
    writeFileSync(join(dir, 'sub\\bin', 'run.js'), '12345') // 5 bytes, bin

    const size = await getPackageInstallSize(createPkg({ filepath: dir }))
    expect(size).toEqual({
      bytes: 9,
      categories: {
        test: { bytes: 4, count: 1 },
        bin: { bytes: 5, count: 1 },
      },
    })
  })

  it('returns zero size for missing directories (ENOENT) and rethrows unreadable subdirectory errors', async () => {
    const dir = makeTempDir()
    expect(await getPackageInstallSize(createPkg({
      filepath: join(dir, 'does-not-exist'),
    }))).toEqual({
      bytes: 0,
      categories: {},
    })

    if (process.platform !== 'win32') {
      const locked = join(dir, 'locked')
      mkdirSync(locked)
      writeFileSync(join(locked, 'secret.js'), 'hello')
      chmodSync(locked, 0o000)
      try {
        // Containers with CAP_DAC_OVERRIDE still allow reading mode-000 dirs
        let enforcesPermissions = false
        try {
          readdirSync(locked)
        }
        catch {
          enforcesPermissions = true
        }
        if (enforcesPermissions)
          await expect(getPackageInstallSize(createPkg({ filepath: dir }))).rejects.toThrow()
      }
      finally {
        chmodSync(locked, 0o755)
      }
    }
  })
})

describe('resolvePackage', () => {
  const tempDirs: string[] = []

  function makeTempDir() {
    const dir = mkdtempSync(join(tmpdir(), 'nmt-resolve-test-'))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0))
      rmSync(dir, { recursive: true, force: true })
  })

  it('handles uninstalled optional packages (missing package.json)', async () => {
    const dir = makeTempDir()
    const pkg = createPkg({
      filepath: join(dir, 'missing-pkg'),
    })
    const resolved = await resolvePackage('pnpm', pkg, { cwd: dir })

    expect(resolved.filepath).toBe('')
    expect(resolved.resolved).toEqual({
      module: 'unknown',
      packageJson: {},
    })
  })

  it('parses UTF-8 BOM package.json and marks peer dependencies', async () => {
    const dir = makeTempDir()
    const json = JSON.stringify({
      name: 'example',
      version: '1.0.0',
      type: 'module',
      peerDependencies: { react: '^18.0.0' },
    })
    writeFileSync(join(dir, 'package.json'), `\uFEFF${json}`)
    const pkg = createPkg({
      filepath: dir,
      dependencies: new Set(['react@18.2.0', 'ms@2.1.2']),
    })

    const resolved = await resolvePackage('pnpm', pkg, { cwd: dir })
    expect(resolved.resolved.module).toBe('esm')
    expect([...resolved.peerDependencies!]).toEqual(['react@18.2.0'])
    expect(resolved.resolved.installSize?.bytes).toBeGreaterThan(0)
  })
})
