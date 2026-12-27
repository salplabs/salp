/** Copy publisher-provided notices; metadata identifiers are never substituted for text. */
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'

export const noticeName = /^(?:licen[sc]e|notice|copying|copyright|unlicense)(?:[._-].*)?$/i
const sourceCodeName = /\.(?:rs|c|cc|cpp|h|hpp|py|js|mjs|ts|tsx|json|toml|yaml|yml|sh)$/i
const licenseName = /^(?:licen[sc]e|copying|unlicense)(?:[._-].*)?$/i
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
export function fullLicenseText(name, text, licenseDirectory = false) {
  return (
    (licenseDirectory || licenseName.test(name)) &&
    !sourceCodeName.test(name) &&
    !/\.spdx$/i.test(name) &&
    text.replace(/^.*\bSPDX-[\w-]+:.*$/gim, '').trim().length > 80 &&
    !/^\s*(?:SPDX-License-Identifier:|see\b)[^\n]*\s*$/i.test(text)
  )
}
export function noticeFiles(directory, { depth = 6 } = {}) {
  const found = [],
    excluded = new Set([
      'node_modules',
      'target',
      '.git',
      '.github',
      'tests',
      'test',
      'examples',
      'benches'
    ])
  let visited = 0
  function walk(current, level, licenseDirectory = false) {
    for (const name of readdirSync(current).sort()) {
      if (++visited > 100000) throw new Error(`Notice tree is too large: ${directory}`)
      const file = join(current, name),
        info = lstatSync(file)
      if (info.isSymbolicLink()) continue
      if (info.isDirectory() && level < depth && !excluded.has(name))
        walk(file, level + 1, licenseDirectory || /^(?:licen[sc]es?|notices?)$/i.test(name))
      if (
        !info.isFile() ||
        sourceCodeName.test(name) ||
        !(noticeName.test(name) || licenseDirectory)
      )
        continue
      if (info.size > 2 * 1024 * 1024) throw new Error(`Oversized notice: ${file}`)
      const text = readFileSync(file, 'utf8')
      found.push({
        path: file,
        name: relative(directory, file).split('\\').join('/'),
        text,
        sha256: sha256(text),
        full: fullLicenseText(name, text, licenseDirectory)
      })
    }
  }
  if (existsSync(directory)) walk(directory, 0)
  return found
}
