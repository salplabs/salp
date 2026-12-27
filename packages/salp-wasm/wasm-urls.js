/**
 * Content-addressable WASM binary URLs for durable Cache Storage.
 * Kept outside `generated/` so `scripts/build.mjs` sync does not delete them.
 * Bundlers rewrite `import.meta.url` to the same hashed assets as wasm-bindgen.
 */
export const workspaceWasmUrl = new URL(
  './generated/workspace/salp_wasm_workspace_bg.wasm',
  import.meta.url
).href
export const worldWasmUrl = new URL('./generated/world/salp_wasm_world_bg.wasm', import.meta.url)
  .href
export { deferredWasmUrl } from './generated/workspace/deferred-url.js'
