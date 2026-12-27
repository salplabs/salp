// Independent NBT inspection shared by Node artifact and real-browser checks.
// This deliberately does not call Salp to inspect the serialized representation.
export function readStructureNbt(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 0
  const scalar = (method, size) => {
    const value = view[method](offset, true)
    offset += size
    return value
  }
  const string = () => {
    const length = scalar('getUint16', 2)
    const value = new TextDecoder().decode(bytes.subarray(offset, offset + length))
    offset += length
    return value
  }
  const value = type => {
    switch (type) {
      case 1:
        return scalar('getInt8', 1)
      case 2:
        return scalar('getInt16', 2)
      case 3:
        return scalar('getInt32', 4)
      case 4:
        return scalar('getBigInt64', 8)
      case 5:
        return scalar('getFloat32', 4)
      case 6:
        return scalar('getFloat64', 8)
      case 7: {
        const length = scalar('getInt32', 4)
        const result = bytes.slice(offset, offset + length)
        offset += length
        return result
      }
      case 8:
        return string()
      case 9: {
        const element = scalar('getUint8', 1)
        const length = scalar('getInt32', 4)
        return Array.from({ length }, () => value(element))
      }
      case 10: {
        const result = {}
        for (let tag = scalar('getUint8', 1); tag; tag = scalar('getUint8', 1)) {
          const name = string()
          result[name] = value(tag)
        }
        return result
      }
      case 11:
        return Array.from({ length: scalar('getInt32', 4) }, () => scalar('getInt32', 4))
      case 12:
        return Array.from({ length: scalar('getInt32', 4) }, () => scalar('getBigInt64', 8))
      default:
        throw new Error(`Unexpected NBT type ${type}`)
    }
  }
  if (scalar('getUint8', 1) !== 10) throw new Error('Expected a compound NBT root')
  string()
  const result = value(10)
  if (offset !== bytes.length) throw new Error('Trailing NBT data')
  return result
}

const assert = (condition, message) => {
  if (!condition) throw new Error(message)
}
const json = value =>
  JSON.stringify(value, (_, item) => (typeof item === 'bigint' ? String(item) : item))

export async function checkMcstructureCompression(
  api,
  fixture,
  uncompressed,
  inflate,
  saveAndReload
) {
  const original = readStructureNbt(uncompressed)
  const expected = original.structure
  const inspect = async bytes => {
    const outer = readStructureNbt(bytes)
    assert(
      outer.format_version === 2 && outer.compression === 1,
      'Writer must select version 2 and zlib'
    )
    assert(outer.structure instanceof Uint8Array, 'Structure must be an NBT byte array')
    const structure = readStructureNbt(await inflate(outer.structure))
    assert(
      !('size' in structure) && !('format_version' in structure),
      'Only structure may be compressed'
    )
    return { outer, structure }
  }
  const created = await api.createMcstructure({ size: [1, 1, 1] })
  await inspect(created)
  const preview = await api.parseMcstructure(fixture.slice())
  const rawPreview = await api.parseMcstructure(uncompressed.slice())
  assert(json(preview) === json(rawPreview), 'Compressed and uncompressed previews must match')
  assert(preview.palette[0].name === 'minecraft:stone', 'Fixture palette must load')
  const edited = await api.applyMcstructureEdits(fixture.slice(), [
    { x: 1, y: 0, z: 0, paletteIndex: 0 }
  ])
  assert(
    json((await inspect(edited)).structure.block_indices[0]) === '[0,0]',
    'Stateless edit must serialize'
  )
  const session = await api.openMcstructureSession(fixture.slice())
  try {
    await session.applyEdits([{ x: 1, y: 0, z: 0, paletteIndex: 0 }])
    await session.undo()
    assert(
      json((await inspect(await session.write())).structure.block_indices[0]) === '[0,1]',
      'Undo must restore indices'
    )
    await session.redo()
    await session.resize([3, 1, 1])
    const saved = await session.write()
    const reloaded = await saveAndReload(saved)
    const { outer, structure } = await inspect(reloaded)
    assert(json(outer.size) === '[3,1,1]', 'Resize must persist')
    assert(
      json(outer.structure_world_origin) === '[10,20,30]',
      'Origin must remain outside the compressed payload'
    )
    assert(
      outer.future_root_tag === 45n && outer.author === original.author,
      'Root metadata must persist'
    )
    assert(json(structure.block_indices) === '[[0,0,2],[1,-1,-1]]', 'Both layers must persist')
    assert(
      structure.palette.default.block_palette[2].name === 'minecraft:air',
      'Resize adds air cells'
    )
    structure.palette.default.block_palette = structure.palette.default.block_palette.slice(0, 2)
    for (const key of ['entities', 'palette', 'future_structure_tag']) {
      assert(json(structure[key]) === json(expected[key]), `${key} and unknown tags must persist`)
    }
    const reopened = await api.openMcstructureSession(reloaded.slice())
    try {
      await inspect(await reopened.write())
    } finally {
      await reopened.close()
    }
  } finally {
    await session.close()
  }
}
