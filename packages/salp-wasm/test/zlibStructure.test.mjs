import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { onTestFinished, test } from 'vite-plus/test'
import { inflateSync } from 'node:zlib'
import {
  createFixtures,
  writeFixtures
} from '../../../crates/bedrock_formats/tests/fixtures/generate_zlib_structure.mjs'
import { readStructureNbt } from '../smoke/support/mcstructureChecks.mjs'

const fixtures = resolve(import.meta.dirname, '../../../crates/bedrock_formats/tests/fixtures')

function compressedState(bytes) {
  const outer = readStructureNbt(bytes)
  assert.equal(outer.format_version, 2)
  assert.equal(outer.compression, 1)
  assert.ok(
    outer.structure instanceof Uint8Array,
    'compressed structure must remain an NBT byte array'
  )
  const inflated = inflateSync(outer.structure, { info: true })
  assert.equal(
    inflated.engine.bytesWritten,
    outer.structure.length,
    'zlib must consume the complete compressed payload'
  )
  const { structure: _compressed, ...metadata } = outer
  return { metadata, payload: inflated.buffer, structure: readStructureNbt(inflated.buffer) }
}

test('fixture generation preserves authored NBT and the complete inflated zlib payload', () => {
  const output = mkdtempSync(join(tmpdir(), 'salp-nbt-fixtures-'))
  onTestFinished(() => rmSync(output, { recursive: true, force: true }))
  writeFixtures(output)
  const uncompressed = readFileSync(join(output, 'uncompressed_structure.mcstructure'))
  assert.deepEqual(
    uncompressed,
    readFileSync(join(fixtures, 'uncompressed_structure.mcstructure')),
    'uncompressed NBT must remain byte-identical'
  )
  const actual = compressedState(readFileSync(join(output, 'zlib_structure.mcstructure')))
  const expected = compressedState(readFileSync(join(fixtures, 'zlib_structure.mcstructure')))
  // Bundled zlib versions may choose different valid streams. NBT metadata,
  // inflated bytes and the independently decoded structure must all agree.
  assert.deepEqual(actual, expected)
  assert.deepEqual(actual.structure, readStructureNbt(uncompressed).structure)
  assert.deepEqual(createFixtures(), createFixtures(), 'generation must be deterministic')
})
