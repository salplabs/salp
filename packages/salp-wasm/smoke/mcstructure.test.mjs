import { test } from 'vite-plus/test'
import { structureChecksApi } from './support/worldService.mjs'
import { initializeBedrockData } from './support/bedrockData.mjs'
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inflateSync } from 'node:zlib'
import { checkMcstructureCompression } from './support/mcstructureChecks.mjs'

test('the world artifact edits and saves mcstructure files', async () => {
  const root = new URL('../generated/world/', import.meta.url)
  const world = await import(new URL('salp_wasm_world.js', root))
  await world.default({ module_or_path: await readFile(new URL('salp_wasm_world_bg.wasm', root)) })
  await initializeBedrockData(world)
  const fixtureRoot = new URL('../../../crates/bedrock_formats/tests/fixtures/', import.meta.url)
  const directory = await mkdtemp(join(tmpdir(), 'salp-mcstructure-'))
  try {
    await checkMcstructureCompression(
      structureChecksApi(world),
      await readFile(new URL('zlib_structure.mcstructure', fixtureRoot)),
      await readFile(new URL('uncompressed_structure.mcstructure', fixtureRoot)),
      bytes => inflateSync(bytes),
      async bytes => {
        const file = join(directory, 'saved.mcstructure')
        await writeFile(file, bytes)
        return readFile(file)
      }
    )
    console.log(
      'PASS: compiled WASM mcstructure create, parse, edit, undo, redo, resize, save and reopen; independent zlib/NBT inspection.'
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
