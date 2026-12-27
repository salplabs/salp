/** The page that compares models, particles, textures and sounds with the base.
 *
 * `salp-visuals.json` comes from the build, which ran the pull request's code.
 * `parseVisuals` rebuilds it from the parts it knows, and the page may only run
 * the script of this action and load nothing. */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { escape } from './html.mjs'

export const VISUALS = 'salp-visuals.json'
export const MAX_VISUALS = 32 * 1024 * 1024
const MAX_ITEMS = 200
const KINDS = ['model', 'particle', 'texture', 'sound']
/** Built from `page/` when the action is published. */
const SCRIPT = new URL('../dist/visuals.js', import.meta.url)

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

/** The comparison, or nothing if any part isn't as `salp ci` writes it. */
export function parseVisuals(text) {
  try {
    const data = JSON.parse(text)
    const fail = () => {
      throw new Error('unexpected data')
    }
    const words = value => (typeof value === 'string' && value.length <= 1000 ? value : fail())
    if (data.version !== 1 || !Array.isArray(data.files) || !Array.isArray(data.items)) fail()
    const files = data.files.map(({ path, json, data }) => {
      if (json !== undefined) return { path: words(path), json }
      return typeof data === 'string' && /^[A-Za-z0-9+/]*={0,2}$/.test(data)
        ? { path: words(path), data }
        : fail()
    })
    const index = value => (Number.isInteger(value) && value in files ? value : fail())
    const maybe = value => (value === null || value === undefined ? null : index(value))
    const list = value => value.map(index)
    const looks = {
      model: look => ({
        owner: maybe(look.owner),
        identifier: words(look.identifier),
        geometry: index(look.geometry),
        textures: list(look.textures),
        animations: list(look.animations),
        animationControllers: list(look.animationControllers),
        renderControllers: list(look.renderControllers)
      }),
      particle: look => ({ definition: index(look.definition), texture: maybe(look.texture) }),
      texture: index,
      sound: index
    }
    const items = data.items.slice(0, MAX_ITEMS).map(item => {
      if (!isObject(item) || !KINDS.includes(item.kind)) fail()
      const look = value => (value === null ? null : looks[item.kind](value))
      const { kind, name, before, after } = item
      if (before === null && after === null) fail()
      return { kind, name: words(name), before: look(before), after: look(after) }
    })
    const omitted = Number.isSafeInteger(data.omitted) && data.omitted > 0 ? data.omitted : 0
    return items.length
      ? {
          version: 1,
          items,
          files,
          omitted: Math.min(Number.MAX_SAFE_INTEGER, omitted + (data.items.length - items.length))
        }
      : undefined
  } catch {
    return undefined
  }
}

/** How many of each kind changed. */
export const visualCounts = ({ items }) =>
  Object.fromEntries(KINDS.map(kind => [kind, items.filter(item => item.kind === kind).length]))

export const pageScript = () => (existsSync(SCRIPT) ? readFileSync(SCRIPT, 'utf8') : undefined)

export function visualsPage({ pr, visuals, script }) {
  // Neither may end its element early, and the hash must match what a browser
  // reads: HTML replaces NUL and line breaks of other systems.
  const code = script
    .replaceAll('</script', '<\\/script')
    .replaceAll('\0', '\\x00')
    .replace(/\r\n?/g, '\n')
  const data = JSON.stringify(visuals).replaceAll('<', '\\u003c')
  const hash = createHash('sha256').update(code).digest('base64')
  const policy = [
    "default-src 'none'",
    `script-src 'sha256-${hash}' 'wasm-unsafe-eval'`,
    "style-src 'unsafe-inline'",
    'img-src data: blob:',
    'media-src blob:'
  ].join('; ')
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width">
<title>PR ${pr.number}: before and after</title></head><body>
<div id="app" data-number="${escape(String(pr.number))}" data-url="${escape(pr.html_url)}" data-commit="${escape(String(pr.head.sha).slice(0, 7))}"></div>
<noscript>Your browser doesn’t run this page’s script here. Save the page and open the file instead.</noscript>
<script type="application/json" id="visuals">${data}</script>
<script>${code}</script>
</body></html>
`
}
