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
