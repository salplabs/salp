import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { onTestFinished, test } from 'vite-plus/test'
import { checkNoVanillaAssets, RETIRED_SNAPSHOTS, vanillaAssetFailures } from './vanillaAssets.mjs'

const ROOT = fileURLToPath(new URL('../../../', import.meta.url))

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'salp-world-assets-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'crates/bedrock/bedrock_data')
  for (const prefix of [
    'schema',
    'fileDefinition',
    'language',
    'lightningCache',
    'studio/particle/textures'
  ])
    mkdirSync(join(source, prefix), { recursive: true })
  for (const name of ['packDefinitions.json', 'experimentalGameplay.json', 'formatVersions.json'])
    writeFileSync(join(source, name), '{}')
  writeFileSync(join(source, 'studio/particle/textures/particle-halo.png'), Buffer.from([1]))
  const output = join(root, 'dist')
  mkdirSync(join(output, 'assets'), { recursive: true })
  writeFileSync(join(output, 'assets/main.js'), 'app')
  return { root, source, output }
}

test('the checkout, Bedrock data and IDE config bundle no vanilla renderer assets', () => {
  assert.deepEqual(vanillaAssetFailures(), [])
  const vite = readFileSync(join(ROOT, 'apps/ide/vite.config.ts'), 'utf8')
  assert.doesNotMatch(vite, /worldAssets|world\/vanilla/)
})

test('authored studio images and app chunks are not mistaken for vanilla assets', () => {
  const { root, output } = fixture()
  assert.deepEqual(vanillaAssetFailures({ root, outputs: [output] }), [])
})

test('retired snapshots, Bedrock data catalogs and emitted vanilla textures are rejected', () => {
  const { root, source, output } = fixture()
  for (const path of RETIRED_SNAPSHOTS) mkdirSync(join(root, path), { recursive: true })
  writeFileSync(join(source, 'blocks.json'), '{}')
  mkdirSync(join(output, 'world/vanilla/textures/blocks'), { recursive: true })
  writeFileSync(join(output, 'world/vanilla/textures/blocks/stone.png'), Buffer.from([1]))
  mkdirSync(join(output, 'app/textures/entity'), { recursive: true })
  writeFileSync(join(output, 'app/textures/entity/steve.tga'), Buffer.from([1]))
  writeFileSync(join(output, 'app/terrain_texture.json'), '{}')
  mkdirSync(join(output, 'app/textures'), { recursive: true })
  writeFileSync(join(output, 'app/textures/terrain_texture.json'), '{}')
  const failures = vanillaAssetFailures({ root, outputs: [output, join(root, 'missing')] })
  assert.deepEqual(failures, [
    'retired vanilla snapshot exists: crates/bedrock/bedrock_data/world',
    'retired vanilla snapshot exists: apps/ide/public/world',
    'Bedrock data holds vanilla asset: blocks.json',
    `build output emits world assets: ${join(output, 'world')}`,
    'build output emits vanilla asset: app/textures/entity/steve.tga',
    'build output emits vanilla asset: app/textures/terrain_texture.json',
    'build output emits vanilla asset: world/vanilla/textures/blocks/stone.png',
    `missing build output: ${join(root, 'missing')}`
  ])
  assert.throws(
    () => checkNoVanillaAssets({ root, outputs: [output] }),
    /retired vanilla snapshot exists/
  )
})
