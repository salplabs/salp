/** Evaluate the shipped ESM chunks in HTML order before embedding them in Tauri.
 * The manifest alone cannot catch a class evaluating before its base class.
 * Run in its own Node process because the browser globals belong to this check.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { JSDOM } from 'jsdom'
import {
  EXTENSION_IMPLEMENTATIONS,
  staticManifestGraph,
  studioManifestEntries
} from './checkWebBuild.mjs'

const root = resolve(process.argv[2])
const html = readFileSync(join(root, 'index.html'), 'utf8')
const manifest = JSON.parse(readFileSync(join(root, '.vite/manifest.json'), 'utf8'))
const { reachable } = staticManifestGraph(manifest, html)
for (const key of [
  ...studioManifestEntries(manifest).map(studio => studio.key),
  ...EXTENSION_IMPLEMENTATIONS
]) {
  assert.equal(manifest[key]?.isDynamicEntry, true, `${key} must remain dynamic`)
  assert.equal(reachable.has(key), false, `${key} leaked into desktop startup`)
}

const { window } = new JSDOM(html, {
  url: 'http://tauri.localhost/',
  pretendToBeVisual: true
})
const { document, location, HTMLElement, Element, Node, MutationObserver } = window
Object.assign(globalThis, {
  window,
  getComputedStyle: window.getComputedStyle.bind(window),
  document,
  location,
  HTMLElement,
  Element,
  Node,
  MutationObserver
})
Object.defineProperty(globalThis, 'localStorage', {
  value: window.localStorage,
  configurable: true
})
globalThis.fetch = () => new Promise(() => {})
globalThis.matchMedia = window.matchMedia = () => ({ matches: false, addEventListener() {} })
globalThis.ResizeObserver = class {
  observe() {}
  disconnect() {}
}
// Leave IPC pending. This checks synchronous evaluation, not workspace mounting.
window.__TAURI_INTERNALS__ = { invoke: () => new Promise(() => {}) }
for (const script of window.document.querySelectorAll('script[type="module"][src]')) {
  const url = new URL(script.src)
  assert.equal(url.origin, window.location.origin)
  await import(pathToFileURL(join(root, url.pathname)).href)
}
assert.equal(performance.getEntriesByName('salp-startup:entry-evaluated').length, 1)
// Connecting is the first time a desktop session loads the editor palette.
// Evaluate this entry before any editor opens so another import cannot hide a cycle.
const client = manifest['app/language/client/ideLanguageClient.ts']
assert.equal(client?.isDynamicEntry, true)
const { IdeLanguageClient } = await import(pathToFileURL(join(root, client.file)).href)
assert.equal(typeof IdeLanguageClient, 'function')
// Leave IPC and other effects pending outside the native shell.
process.exit(0)
