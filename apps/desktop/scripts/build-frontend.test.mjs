import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'
import { stageFrontend } from './build-frontend.mjs'

test('desktop staging excludes the bundle', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'salp-frontend-'))
  const source = path.join(directory, 'public')
  const output = path.join(directory, 'staged')
  fs.mkdirSync(path.join(source, 'assets'), { recursive: true })
  fs.writeFileSync(path.join(source, 'index.html'), 'frontend')
  fs.writeFileSync(path.join(source, 'assets/worker.js'), 'fetch bundle')
  fs.writeFileSync(path.join(source, 'assets/salp_wasm_language_bg-hash.wasm'), 'web-only wasm')
  fs.writeFileSync(path.join(source, 'assets/codec.wasm'), 'shared wasm')
  fs.writeFileSync(path.join(source, 'assets/salp-bedrock-0.1.0-hash.bin'), Buffer.from('external'))
  stageFrontend(source, output)
  assert.equal(fs.readFileSync(path.join(output, 'assets/worker.js'), 'utf8'), 'fetch bundle')
  assert.equal(
    fs
      .readdirSync(path.join(output, 'assets'))
      .some(name => name.endsWith('.bin') || name.startsWith('salp_wasm_')),
    false
  )
  assert.equal(fs.readFileSync(path.join(output, 'assets/codec.wasm'), 'utf8'), 'shared wasm')
  fs.writeFileSync(path.join(output, 'stale.txt'), '')
  stageFrontend(source, output)
  assert.equal(fs.existsSync(path.join(output, 'stale.txt')), false)
  assert.equal(fs.existsSync(path.join(source, 'assets/salp-bedrock-0.1.0-hash.bin')), true)
  fs.writeFileSync(path.join(source, 'assets/salp-bedrock-0.1.0.hash.bin'), Buffer.from('external'))
  stageFrontend(source, output)
  assert.equal(
    fs.readdirSync(path.join(output, 'assets')).some(name => name.endsWith('.bin')),
    false
  )
  fs.writeFileSync(
    path.join(source, 'assets/salp-bedrock-0.1.0.hash.bin'),
    Buffer.from('different')
  )
  assert.throws(() => stageFrontend(source, output), /one distinct frontend Bedrock bundle/)
  assert.equal(fs.readFileSync(path.join(output, 'index.html'), 'utf8'), 'frontend')
  fs.rmSync(directory, { recursive: true, force: true })
})
