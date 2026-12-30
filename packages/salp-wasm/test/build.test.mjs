import assert from 'node:assert/strict'
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished, test } from 'vite-plus/test'
import {
  bindgenFlags,
  cargoProfile,
  checkEngineSizes,
  fileHashes,
  isFresh,
  parseArgs,
  syncDirectory
} from '../scripts/build.mjs'

test('binding freshness covers tool inputs, deleted outputs and damaged outputs', () => {
  const root = mkdtempSync(join(tmpdir(), 'salp-wasm-fresh-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const output = join(root, 'output')
  mkdirSync(output)
  const state = join(root, 'state.json')
  writeFileSync(join(output, 'engine.wasm'), 'binary')
  writeFileSync(state, JSON.stringify({ input: 'tool-and-binary', outputs: fileHashes(output) }))
  assert.equal(isFresh(output, state, 'tool-and-binary'), true)
  assert.equal(isFresh(output, state, 'new-tool-version'), false)
  writeFileSync(join(output, 'engine.wasm'), 'damaged')
  assert.equal(isFresh(output, state, 'tool-and-binary'), false)
  rmSync(join(output, 'engine.wasm'))
  assert.equal(isFresh(output, state, 'tool-and-binary'), false)
})

test('synchronization preserves unchanged timestamps and sibling artifact directories', () => {
  const root = mkdtempSync(join(tmpdir(), 'salp-wasm-sync-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const staged = join(root, 'staged'),
    output = join(root, 'output')
  mkdirSync(staged)
  mkdirSync(join(output, 'build'), { recursive: true })
  writeFileSync(join(staged, 'engine.js'), 'new')
  writeFileSync(join(output, 'stale.js'), 'old')
  writeFileSync(join(output, 'build', 'engine.js'), 'sibling')
  syncDirectory(staged, output)
  const modified = statSync(join(output, 'engine.js')).mtimeMs
  syncDirectory(staged, output)
  assert.equal(statSync(join(output, 'engine.js')).mtimeMs, modified)
  assert.equal(readFileSync(join(output, 'build', 'engine.js'), 'utf8'), 'sibling')
  assert.deepEqual(fileHashes(output), fileHashes(staged))
})

test('release verification is explicit and skip-build is restricted', () => {
  assert.deepEqual(parseArgs([]), {
    mode: 'build',
    offline: false,
    release: false,
    skipBuild: false
  })
  assert.equal(parseArgs(['verify', '--skip-build']).skipBuild, true)
  assert.equal(parseArgs(['verify']).release, false)
  assert.equal(parseArgs(['package']).release, true)
  assert.equal(parseArgs(['build', '--release']).release, true)
  assert.equal(parseArgs(['verify', '--release', '--offline']).release, true)
  assert.throws(() => parseArgs(['package', '--skip-build']), /only valid with verify/)
  assert.throws(() => parseArgs(['build', '--typo']), /Unknown argument/)
})

test('release bindings strip metadata while development retains named stack traces', () => {
  assert.deepEqual(bindgenFlags(parseArgs(['build']).release), ['--target', 'web'])
  assert.deepEqual(bindgenFlags(parseArgs(['package']).release), [
    '--target',
    'web',
    '--remove-name-section',
    '--remove-producers-section'
  ])
})

test('development artifacts build incrementally while verified and shipped artifacts use wasm-release', () => {
  assert.equal(cargoProfile(parseArgs(['build'])), 'fast-release')
  assert.equal(cargoProfile(parseArgs(['build', '--release'])), 'wasm-release')
  assert.equal(cargoProfile(parseArgs(['verify'])), 'wasm-release')
  assert.equal(cargoProfile(parseArgs(['package'])), 'wasm-release')
})

test('release limits cover both halves of a split workspace and the world engine', () => {
  const root = mkdtempSync(join(tmpdir(), 'salp-size-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  for (const name of ['workspace', 'world']) mkdirSync(join(root, name))
  const startup = join(root, 'workspace/salp_wasm_workspace_bg.wasm')
  const deferred = join(root, 'workspace/salp_wasm_workspace_deferred-12345678.wasm')
  const world = join(root, 'world/salp_wasm_world_bg.wasm')
  for (const path of [startup, world]) writeFileSync(path, 'x')
  assert.throws(() => checkEngineSizes(root), /one deferred/)
  writeFileSync(deferred, 'x')
  checkEngineSizes(root)
  truncateSync(startup, 19_200_001)
  assert.throws(() => checkEngineSizes(root), /workspace startup/)
  truncateSync(startup, 19_200_000)
  truncateSync(deferred, 16_400_001)
  assert.throws(() => checkEngineSizes(root), /complete workspace/)
  truncateSync(deferred, 16_400_000)
  checkEngineSizes(root)
  truncateSync(world, 6_500_001)
  assert.throws(() => checkEngineSizes(root), /world WASM/)
})
