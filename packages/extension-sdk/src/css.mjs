import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const require = createRequire(
  import.meta.url.startsWith('file:') ? import.meta.url : join(process.cwd(), 'package.json')
)

const TOP_LEVEL_AT_RULES = new Set(['@property', '@keyframes', '@-webkit-keyframes', '@font-face'])

/**
 * Loads Salp's UI Tailwind theme tokens without importing `styles.css` or emitting `:root`
 * declarations, so extensions share the host's live CSS custom properties.
 */
export function extensionTailwindTheme() {
  const path = require.resolve('@salplabs/ui/tailwind.css')
  return readFileSync(path, 'utf8')
    .replace(/@import\s+['"]\.\/styles\.css['"]\s*;/g, '')
    .replace(/@theme\s+static\b/g, '@theme reference')
}

/**
 * Splits CSS text into top-level rules and statements, stripping comments while respecting
 * strings, escapes and balanced braces.
 */
function parseTopLevel(css) {
  const items = []
  const length = css.length
  let index = 0

  function skipTrivia() {
    while (index < length) {
      const ch = css[index]
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f') {
        index++
      } else if (ch === '/' && css[index + 1] === '*') {
        index += 2
        while (index < length && !(css[index] === '*' && css[index + 1] === '/')) index++
        if (index < length) index += 2
      } else {
        break
      }
    }
  }

  function readQuoted(quote) {
    const start = index
    index++
    while (index < length) {
      const ch = css[index]
      if (ch === '\\') {
        index += 2
      } else if (ch === quote) {
        index++
        break
      } else {
        index++
      }
    }
    return css.slice(start, index)
  }

  while (index < length) {
    skipTrivia()
    if (index >= length) break
    let prelude = ''
    let depth = 0
    let bodyStart = -1
    let bodyEnd = -1
    let isBlock = false

    while (index < length) {
      const ch = css[index]
      if (ch === '"' || ch === "'") {
        const quoted = readQuoted(ch)
        if (!isBlock) prelude += quoted
        continue
      }
      if (ch === '\\') {
        const escaped = css.slice(index, index + 2)
        index += 2
        if (!isBlock) prelude += escaped
        continue
      }
      if (ch === '/' && css[index + 1] === '*') {
        index += 2
        while (index < length && !(css[index] === '*' && css[index + 1] === '/')) index++
        if (index < length) index += 2
        continue
      }
      if (ch === '{') {
        if (depth === 0) {
          isBlock = true
          bodyStart = index + 1
        }
        depth++
        index++
        continue
      }
      if (ch === '}') {
        depth--
        if (depth === 0 && isBlock) {
          bodyEnd = index
          index++
          break
        }
        index++
        continue
      }
      if (ch === ';' && depth === 0) {
        index++
        break
      }
      if (!isBlock) prelude += ch
      index++
    }

    const trimmedPrelude = prelude.trim()
    if (!trimmedPrelude && !isBlock) continue
    if (isBlock) {
      const body = bodyEnd >= bodyStart ? css.slice(bodyStart, bodyEnd) : ''
      items.push({ kind: 'block', prelude: trimmedPrelude, body })
    } else {
      items.push({ kind: 'statement', prelude: trimmedPrelude })
    }
  }
  return items
}

function atRuleName(prelude) {
  const match = prelude.match(/^@[a-z-]+/i)
  return match ? match[0].toLowerCase() : null
}

function scopeBlocks(css, selector) {
  const layerStatements = []
  const layers = []
  const scoped = []
  const topLevel = []

  for (const item of parseTopLevel(css)) {
    const rule = atRuleName(item.prelude)
    if (item.kind === 'statement') {
      if (rule === '@charset') continue
      if (rule === '@layer') layerStatements.push(`${item.prelude};`)
      else topLevel.push(`${item.prelude};`)
      continue
    }

    if (rule && TOP_LEVEL_AT_RULES.has(rule)) {
      topLevel.push(`${item.prelude}{${item.body}}`)
      continue
    }

    if (rule === '@layer') {
      const nested = scopeBlocks(item.body, selector)
      layerStatements.push(...nested.layerStatements)
      topLevel.push(...nested.topLevel)
      const innerParts = [...nested.layers]
      if (nested.scoped.length) {
        innerParts.push(`@scope (${selector}){${nested.scoped.join('')}}`)
      }
      if (innerParts.length) {
        layers.push(`${item.prelude}{${innerParts.join('')}}`)
      }
      continue
    }

    scoped.push(`${item.prelude}{${item.body}}`)
  }

  return { layerStatements, layers, scoped, topLevel }
}

/**
 * Wraps extension CSS so every style rule applies only inside `[data-extension="<id>"]`.
 * Cascade layers (`@layer utilities`, etc.) stay intact with `@scope` inside each layer,
 * while `@property`, `@keyframes` and `@font-face` remain at top level as CSS requires.
 */
export function scopeCss(css, extensionId) {
  if (!css || !css.trim()) return ''
  const selector = `[data-extension=${JSON.stringify(extensionId)}]`
  const { layerStatements, layers, scoped, topLevel } = scopeBlocks(css, selector)
  const parts = [...layerStatements, ...layers]
  if (scoped.length) parts.push(`@scope (${selector}){${scoped.join('')}}`)
  parts.push(...topLevel)
  return parts.join('\n')
}
