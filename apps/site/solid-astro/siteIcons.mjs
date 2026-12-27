/**
 * Ships only the icons that site islands can name. Discovery and SVG selection
 * reuse the IDE's build helpers instead of sending whole Iconify collections.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { semanticIconNames } from '../../ide/build/semanticIcons.mjs'
import { selectedSolidIconCollections } from '../../ide/build/solidIcons.mjs'

const PUBLIC_ID = 'virtual:site-icons'
const RESOLVED_ID = `\0${PUBLIC_ID}`
const ICON_NAME = /\bi-(lucide|mdi|simple-icons)-([a-z0-9]+(?:-[a-z0-9]+)*)(?![a-z0-9-])/g
const SOURCE = /\.[cm]?[jt]sx?$/
const LUCIDE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** Directories whose components may render inside a site island. */
function siteIconSources(siteRoot) {
  return [
    resolve(siteRoot, 'src/components/solid'),
    resolve(siteRoot, 'src/lib'),
    resolve(siteRoot, '../../packages/ui/src')
  ]
}

function files(path) {
  if (statSync(path).isFile()) return [path]
  return readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
    const child = join(path, entry.name)
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : files(child)
    return SOURCE.test(entry.name) && !/\.(?:test|spec)\./.test(entry.name) ? [child] : []
  })
}

function discoverSiteIcons(siteRoot) {
  const names = new Set()
  const scanned = siteIconSources(siteRoot).flatMap(files)
  for (const file of scanned) {
    const source = readFileSync(file, 'utf8')
    for (const match of source.matchAll(ICON_NAME)) names.add(`${match[1]}:${match[2]}`)
    for (const name of semanticIconNames(file, source)) {
      const qualified = name.match(/^(?:i-)?(lucide|mdi|simple-icons)[:-](.+)$/)
      if (qualified) names.add(`${qualified[1]}:${qualified[2]}`)
      else if (LUCIDE.test(name)) names.add(`lucide:${name}`)
    }
  }
  return { names: [...names].sort(), files: scanned }
}

export function siteIcons({ root }) {
  const ideRoot = resolve(root, '../ide')
  return {
    name: 'salp-site-icons',
    resolveId(id) {
      return id === PUBLIC_ID ? RESOLVED_ID : undefined
    },
    load(id) {
      if (id !== RESOLVED_ID) return undefined
      const { names, files: scanned } = discoverSiteIcons(root)
      for (const file of scanned) this.addWatchFile(file)
      // Bare semantic strings can be labels; only names with real glyphs are kept.
      const known = names.filter((name) => {
        try {
          return selectedSolidIconCollections(ideRoot, [name]).length > 0
        } catch {
          return false
        }
      })
      return `export default ${JSON.stringify(selectedSolidIconCollections(ideRoot, known))}`
    }
  }
}
