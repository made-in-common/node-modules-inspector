import type { FileCategory, PackageInstallSizeInfo, PackageNodeRaw } from './types'
import { lstatSync, readdirSync } from 'node:fs'
import { relative, sep } from 'node:path'

const EXT_CATEGORY_MAP = new Map<string, FileCategory>([
  ['map', 'map'],
  ['exe', 'bin'],
  ['css', 'css'],
  ['scss', 'css'],
  ['sass', 'css'],
  ['less', 'css'],
  ['json', 'json'],
  ['jsonc', 'json'],
  ['json5', 'json'],
  ['yml', 'json'],
  ['yaml', 'json'],
  ['htm', 'html'],
  ['html', 'html'],
  ['js', 'js'],
  ['jsx', 'js'],
  ['cjs', 'js'],
  ['cjsx', 'js'],
  ['mjs', 'js'],
  ['mjsx', 'js'],
  ['ts', 'ts'],
  ['tsx', 'ts'],
  ['cts', 'ts'],
  ['ctsx', 'ts'],
  ['mts', 'ts'],
  ['mtsx', 'ts'],
  ['vue', 'comp'],
  ['svelte', 'comp'],
  ['astro', 'comp'],
  ['png', 'image'],
  ['jpg', 'image'],
  ['jpeg', 'image'],
  ['gif', 'image'],
  ['svg', 'image'],
  ['md', 'doc'],
  ['txt', 'doc'],
  ['mdx', 'doc'],
  ['markdown', 'doc'],
  ['rst', 'doc'],
  ['wasm', 'wasm'],
  ['wat', 'wasm'],
  ['flow', 'flow'],
  ['ttf', 'font'],
  ['otf', 'font'],
  ['woff', 'font'],
  ['woff2', 'font'],
])

const RE_UNPACKED_PROTOCOL = /^(?:file|link|workspace):/

function isWordCharCode(c: number): boolean {
  return (c >= 48 && c <= 57) // 0-9
    || (c >= 65 && c <= 90) // A-Z
    || (c >= 97 && c <= 122) // a-z
    || c === 95 // _
}

function isWord(str: string): boolean {
  if (!str.length)
    return false
  for (let i = 0; i < str.length; i++) {
    if (!isWordCharCode(str.charCodeAt(i)))
      return false
  }
  return true
}

function toAsciiLower(str: string): string {
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i)
    if (c >= 65 && c <= 90) {
      let out = str.slice(0, i)
      for (let j = i; j < str.length; j++) {
        const cj = str.charCodeAt(j)
        out += cj >= 65 && cj <= 90
          ? String.fromCharCode(cj + 32)
          : str[j]!
      }
      return out
    }
  }
  return str
}

function guessFilenameCategory(base: string): FileCategory {
  if (base.charCodeAt(0) === 46 /* . */)
    return 'other'

  const lastDot = base.lastIndexOf('.')
  if (lastDot === -1)
    return 'other'

  const ext = toAsciiLower(base.slice(lastDot + 1))
  const prevDot = base.lastIndexOf('.', lastDot - 1)

  let mid: string | undefined
  if (prevDot !== -1) {
    mid = toAsciiLower(base.slice(prevDot + 1, lastDot))
    if ((mid === 'test' || mid === 'tests' || mid === 'spec' || mid === 'specs') && isWord(ext))
      return 'test'
  }

  const mapped = EXT_CATEGORY_MAP.get(ext)
  if (mapped === 'ts' && prevDot !== -1) {
    if (mid === 'd')
      return 'dts'
    if (isWord(mid!)) {
      const prevPrevDot = base.lastIndexOf('.', prevDot - 1)
      if (prevPrevDot !== -1 && toAsciiLower(base.slice(prevPrevDot + 1, prevDot)) === 'd')
        return 'dts'
    }
  }

  return mapped ?? 'other'
}

export function getPackageInstallSizeSync(
  pkg: PackageNodeRaw,
): PackageInstallSizeInfo | undefined {
  if (pkg.workspace || !pkg.name || !pkg.version)
    return
  if (pkg.name.startsWith('#'))
    return
  if (RE_UNPACKED_PROTOCOL.test(pkg.version))
    return
  if (!pkg.filepath)
    return

  const root = pkg.filepath
  const categories: PackageInstallSizeInfo['categories'] = {}
  let bytes = 0

  function traverse(dir: string, dirCategory: 'test' | 'bin' | null, hasBackslash: boolean) {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    }
    catch (err: any) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR' && err?.code !== 'ELOOP')
        throw err
      return
    }

    for (let i = 0; i < entries.length; i++) {
      const n = entries[i]!
      const name = n.name
      if (n.isFile()) {
        const fullPath = dir + sep + name
        let size = 0
        try {
          const stats = lstatSync(fullPath, { throwIfNoEntry: false })
          if (stats)
            size = stats.size
        }
        catch {
          size = 0
        }

        let type: FileCategory
        if (hasBackslash || name.includes('\\')) {
          type = guessFileCategory(relative(root, fullPath))
        }
        else if (dirCategory === 'test') {
          type = 'test'
        }
        else if (dirCategory === 'bin') {
          type = name.charCodeAt(0) === 46 /* . */
            ? 'other'
            : 'bin'
        }
        else {
          type = guessFilenameCategory(name)
        }

        bytes += size
        const entry = categories[type]
        if (entry) {
          entry.bytes += size
          entry.count += 1
        }
        else {
          categories[type] = { bytes: size, count: 1 }
        }
      }
      else if (n.isDirectory()) {
        if (name.charCodeAt(0) === 46 /* . */ || name === 'node_modules')
          continue

        const nextHasBackslash = hasBackslash || name.includes('\\')
        let nextDirCategory = dirCategory
        if (!nextHasBackslash && nextDirCategory !== 'test') {
          if (name === 'test' || name === 'tests' || name === '__tests__')
            nextDirCategory = 'test'
          else if (nextDirCategory === null && (name === 'bin' || name === 'binary'))
            nextDirCategory = 'bin'
        }

        traverse(dir + sep + name, nextDirCategory, nextHasBackslash)
      }
    }
  }

  traverse(root, null, false)

  return {
    bytes,
    categories,
  }
}

export async function getPackageInstallSize(
  pkg: PackageNodeRaw,
): Promise<PackageInstallSizeInfo | undefined> {
  return getPackageInstallSizeSync(pkg)
}

export function guessFileCategory(file: string): FileCategory {
  let hasDotDir = false
  let hasBinDir = false
  let start = 0
  const len = file.length

  for (let i = 0; i < len; i++) {
    const c = file.charCodeAt(i)
    if (c === 47 /* / */ || c === 92 /* \ */) {
      const segLen = i - start
      if (segLen > 0) {
        if (
          (segLen === 4 && file.startsWith('test', start))
          || (segLen === 5 && file.startsWith('tests', start))
          || (segLen === 9 && file.startsWith('__tests__', start))
        ) {
          return 'test'
        }
        if (
          !hasDotDir
          && segLen >= 2
          && file.charCodeAt(start) === 46 /* . */
          && isWordCharCode(file.charCodeAt(start + 1))
        ) {
          hasDotDir = true
        }
        if (
          !hasBinDir
          && (
            (segLen === 3 && file.startsWith('bin', start))
            || (segLen === 6 && file.startsWith('binary', start))
          )
        ) {
          hasBinDir = true
        }
      }
      start = i + 1
    }
  }

  if (hasDotDir)
    return 'other'

  const base = start === 0
    ? file
    : file.slice(start)
  if (base.charCodeAt(0) === 46 /* . */)
    return 'other'
  if (hasBinDir)
    return 'bin'

  return guessFilenameCategory(base)
}
