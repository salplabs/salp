import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { onTestFinished, test } from 'vite-plus/test'
import { stageFrontend } from './build-frontend.mjs'

test('desktop staging replaces the last frontend and rejects files of the web app', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'salp-frontend-'))
  onTestFinished(() => fs.rmSync(directory, { recursive: true, force: true }))
  const source = path.join(directory, 'public')
  const output = path.join(directory, 'staged')
  fs.mkdirSync(path.join(source, 'assets'), { recursive: true })
  assert.throws(() => stageFrontend(source, output), /index\.html is missing/)
  fs.writeFileSync(path.join(source, 'index.html'), 'frontend')
  fs.writeFileSync(path.join(source, 'assets/codec.wasm'), 'shared wasm')
  fs.mkdirSync(output)
  fs.writeFileSync(path.join(output, 'stale.txt'), '')
  stageFrontend(source, output)
  assert.deepEqual(fs.readdirSync(output, { recursive: true }).sort(), [
    'assets',
    path.join('assets', 'codec.wasm'),
    'index.html'
  ])
  for (const name of ['salp_wasm_world_bg-hash.wasm', 'salp-bedrock-0.1.0-hash.bin']) {
    const file = path.join(source, 'assets', name)
    fs.writeFileSync(file, 'web')
    assert.throws(() => stageFrontend(source, output), /file of the web app/)
    fs.rmSync(file)
  }
  assert.equal(fs.readFileSync(path.join(output, 'index.html'), 'utf8'), 'frontend')
})
