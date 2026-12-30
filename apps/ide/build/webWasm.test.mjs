import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { onTestFinished, test } from 'vite-plus/test'
import { webAssetName, webWasm, webWasmPreview } from './webWasm.ts'

test('only the web workspace module is gzip packaged', () => {
  const wasm = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0])
  const asset = name => ({
    type: 'asset',
    fileName: webAssetName({ names: [name] })
      .replace('[name]', name.slice(0, -5))
      .replace('[extname]', '.wasm')
      .replace('[hash]', 'HASH'),
    source: wasm
  })
  const workspace = asset('salp_wasm_workspace_bg.wasm')
  const world = asset('salp_wasm_world_bg.wasm')
  webWasm().generateBundle({}, { workspace, world })
  assert.match(workspace.fileName, /\.wasm\.gz$/)
  assert.deepEqual(gunzipSync(workspace.source), wasm)
  assert.match(world.fileName, /\.wasm$/)
  assert.equal(world.source, wasm)
})

test('the preview sends the compressed module as a file, not as an encoding', () => {
  let handle
  const middlewares = { use: middleware => (handle = middleware) }
  webWasmPreview().configurePreviewServer({ middlewares })
  // The preview server names the encoding after the end of the file name.
  const sent = url => {
    const request = { url, headers: { 'accept-encoding': 'gzip, br' } }
    let headers
    const response = { writeHead: (_, given) => (headers = given) }
    handle(request, response, () =>
      response.writeHead(200, { 'Content-Encoding': 'gzip', 'Content-Length': 8 })
    )
    return [request.headers['accept-encoding'], headers]
  }
  assert.deepEqual(sent('/assets/salp_wasm_workspace_bg-HASH.wasm.gz'), [
    'identity',
    { 'Content-Length': 8 }
  ])
  assert.deepEqual(sent('/assets/main.js.gz'), [
    'gzip, br',
    { 'Content-Encoding': 'gzip', 'Content-Length': 8 }
  ])
})

test('the Cloudflare limit applies to every file on disk, including copied public assets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'salp-web-size-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'data.bin')
  writeFileSync(file, '')
  const check = () => webWasm().writeBundle.call({ error: assert.fail }, { dir })
  truncateSync(file, 25 * 1024 * 1024)
  check()
  truncateSync(file, 25 * 1024 * 1024 + 1)
  assert.throws(check, /exceeds 25 MiB.*data.bin/)
})
