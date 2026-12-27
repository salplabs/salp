import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { onTestFinished, test, vi } from 'vite-plus/test'
import { createDeferredEngine } from '../deferred.js'
import { connectDeferred } from '../scripts/split.mjs'

// (import "primary" "table" (table 1 funcref)) (elem (i32.const 0) (func (result i32) i32.const 42))
const DEFERRED = Uint8Array.from([
  ...[0, 97, 115, 109, 1, 0, 0, 0],
  ...[1, 5, 1, 0x60, 0, 1, 0x7f],
  ...[2, 19, 1, 7, ...Buffer.from('primary'), 5, ...Buffer.from('table'), 1, 0x70, 0, 1],
  ...[3, 2, 1, 0],
  ...[9, 7, 1, 0, 0x41, 0, 0x0b, 1, 0],
  ...[10, 6, 1, 4, 0, 0x41, 42, 0x0b]
])

function engine(url) {
  const table = new WebAssembly.Table({ element: 'anyfunc', initial: 1 })
  return createDeferredEngine({
    url,
    table: 'table',
    primary: () => ({ table }),
    imports: () => ({})
  })
}

test('the first placeholder call loads the deferred functions synchronously', () => {
  const directory = mkdtempSync(join(tmpdir(), 'salp-wasm-deferred-'))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  const file = join(directory, 'deferred.wasm')
  writeFileSync(file, DEFERRED)
  const { placeholders } = engine(pathToFileURL(file).href)
  assert.equal(placeholders['0'](), 42)
  rmSync(file)
  assert.equal(placeholders['0'](), 42)
})

test('a provided module needs no request', () => {
  const { placeholders, provide } = engine('file:///missing/deferred.wasm')
  provide(new WebAssembly.Module(DEFERRED))
  assert.equal(placeholders['0'](), 42)
})

test('a failed load reports the engine as broken', () => {
  const report = vi.fn()
  vi.stubGlobal('salpReportPanic', report)
  onTestFinished(() => void vi.unstubAllGlobals())
  const { placeholders } = engine('file:///missing/deferred.wasm')
  assert.throws(() => placeholders['0'](), /ENOENT/)
  assert.match(report.mock.calls[0][0], /could not load: ENOENT/)
})

test('splitting stops when the tools emit something unexpected', () => {
  const primary = new WebAssembly.Module(DEFERRED)
  assert.throws(() => connectDeferred('', primary), /wasm-bindgen output changed/)
  assert.throws(
    () => connectDeferred('function __wbg_get_imports() {}', primary),
    /wasm-split output changed/
  )
})
