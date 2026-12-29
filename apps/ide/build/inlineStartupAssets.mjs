import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const THEME_SCRIPT = '<script src="/salp-theme.js"></script>'

/**
 * Inline the theme preflight into built HTML so first paint needs no extra
 * round trip. Tauri adds the CSP hash for inline scripts in bundled HTML.
 * Never inline stylesheets: a hashed inline `<style>` makes the browser ignore
 * `'unsafe-inline'` in `style-src`, which blocks the styles that the code editor injects
 * at runtime.
 *
 * @param {string} html
 * @param {{ theme: string }} sources
 */
export function inlineStartupAssets(html, { theme }) {
  return html.replace(THEME_SCRIPT, () => `<script>${theme.trim()}</script>`)
}

/** @returns {import('vite').Plugin} */
export function inlineStartupScripts({ root }) {
  return {
    name: 'salp-inline-startup-assets',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler: html =>
        inlineStartupAssets(html, {
          theme: readFileSync(join(root, 'public/salp-theme.js'), 'utf8')
        })
    }
  }
}

export function htmlModuleFiles(html) {
  const files = new Set()
  for (const tag of html.matchAll(/<(?:script|link)\b[^>]*>/gi)) {
    const attributes = Object.fromEntries(
      [...tag[0].matchAll(/([\w-]+)\s*=\s*["']([^"']*)["']/g)].map(([, name, value]) => [
        name.toLowerCase(),
        value
      ])
    )
    const value =
      attributes.type === 'module'
        ? attributes.src
        : attributes.rel === 'modulepreload'
          ? attributes.href
          : undefined
    if (!value) continue
    const url = new URL(value, 'https://salp.invalid/')
    assert.equal(url.origin, 'https://salp.invalid', 'the IDE entry must load local modules')
    files.add(decodeURIComponent(url.pathname).replace(/^\//, ''))
  }
  assert.notEqual(files.size, 0, 'the IDE HTML must contain an emitted module entry')
  return files
}
