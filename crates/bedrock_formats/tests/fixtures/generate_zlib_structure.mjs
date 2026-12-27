#!/usr/bin/env node
/** Generate a synthetic little-endian NBT fixture independently of Salp. */
import { writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'

function scalar(bytes, method, value) {
  const buffer = Buffer.alloc(bytes)
  buffer[method](value, 0)
  return buffer
}
const int = value => scalar(4, 'writeInt32LE', value)
function string(value) {
  const data = Buffer.from(value, 'utf8')
  return Buffer.concat([scalar(2, 'writeUInt16LE', data.length), data])
}
function payload(kind, value) {
  switch (kind) {
    case 1: return scalar(1, 'writeInt8', value)
    case 3: return int(value)
    case 4: return scalar(8, 'writeBigInt64LE', BigInt(value))
    case 6: return scalar(8, 'writeDoubleLE', value)
    case 7: return Buffer.concat([int(value.length), value])
    case 8: return string(value)
    case 9: {
      const [element, values] = value
      return Buffer.concat([Buffer.from([element]), int(values.length), ...values.map(item => payload(element, item))])
    }
    case 10: return Buffer.concat([...value.map(([name, tag, item]) => Buffer.concat([
      Buffer.from([tag]), string(name), payload(tag, item)
    ])), Buffer.from([0])])
    case 11: return Buffer.concat([int(value.length), ...value.map(int)])
    default: throw new Error(`Unsupported fixture tag: ${kind}`)
  }
}
const document = compound => Buffer.concat([Buffer.from([10, 0, 0]), payload(10, compound)])

export function createFixtures() {
  const palette = ['minecraft:stone', 'minecraft:water'].map(name => [
    ['name', 8, name], ['states', 10, [['fixture_state', 1, 1]]],
    ['version', 3, 18168865], ['future_palette_tag', 4, 42]
  ])
  const structure = [
    ['block_indices', 9, [11, [[0, 1], [1, -1]]]],
    ['entities', 9, [10, [[
      ['identifier', 8, 'minecraft:armor_stand'], ['Pos', 9, [6, [0.5, 0.0, 0.5]]], ['future_entity_tag', 4, 43]
    ]]]],
    ['palette', 10, [['default', 10, [
      ['block_palette', 9, [10, palette]],
      ['block_position_data', 10, [['0', 10, [
        ['block_entity_data', 10, [['id', 8, 'Chest'], ['future_block_entity_tag', 4, 44]]]
      ]]]]
    ]]]],
    ['future_structure_tag', 11, [7, 8, 9]]
  ]
  const root = [
    ['format_version', 3, 2], ['size', 9, [3, [2, 1, 1]]], ['structure_world_origin', 9, [3, [10, 20, 30]]],
    // Preserve the historical author metadata across fixture regeneration.
    ['author', 8, 'independent Python fixture'], ['future_root_tag', 4, 45],
    ['structure', 7, deflateSync(document(structure))],
    // Detection must be independent of tag order, so this follows the structure.
    ['compression', 3, 1]
  ]
  const uncompressed = root.map(([name, kind, value]) => name === 'structure'
    ? [name, 10, structure] : name === 'compression' ? [name, 3, 0] : [name, kind, value])
  return { compressed: document(root), uncompressed: document(uncompressed) }
}

export function writeFixtures(directory = import.meta.dirname) {
  const fixtures = createFixtures()
  writeFileSync(join(directory, 'zlib_structure.mcstructure'), fixtures.compressed)
  writeFileSync(join(directory, 'uncompressed_structure.mcstructure'), fixtures.uncompressed)
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) writeFixtures(process.argv[2])
