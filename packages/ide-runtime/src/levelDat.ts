const BEDROCK_LEVEL_DAT_STORAGE_VERSION = 10
const BEDROCK_VOID_GENERATOR = 5
const BEDROCK_SUPERFLAT_GENERATOR = 2
const STANDARD_SUPERFLAT_LAYERS =
  '{"biome_id":1,"block_layers":[{"block_name":"minecraft:bedrock","count":1},{"block_name":"minecraft:dirt","count":2},{"block_name":"minecraft:grass_block","count":1}],"encoding_version":6,"preset_id":"ClassicFlat","structure_options":null,"world_version":"version.post_1_18"}'

const TAG_BYTE = 1
const TAG_INT = 3
const TAG_LONG = 4
const TAG_STRING = 8
const TAG_COMPOUND = 10
const TAG_END = 0

function pushInt32(bytes: number[], value: number): void {
  const unsigned = value >>> 0
  bytes.push(
    unsigned & 0xff,
    (unsigned >>> 8) & 0xff,
    (unsigned >>> 16) & 0xff,
    (unsigned >>> 24) & 0xff
  )
}

function pushInt64(bytes: number[], value: bigint): void {
  let unsigned = BigInt.asUintN(64, value)
  for (let index = 0; index < 8; index += 1) {
    bytes.push(Number(unsigned & 0xffn))
    unsigned >>= 8n
  }
}

function pushString(bytes: number[], value: string): void {
  const encoded = new TextEncoder().encode(value)
  if (encoded.length > 0xffff) {
    throw new Error('World metadata contains a string that is too long.')
  }
  bytes.push(encoded.length & 0xff, (encoded.length >>> 8) & 0xff)
  bytes.push(...encoded)
}

function pushName(bytes: number[], name: string): void {
  pushString(bytes, name)
}

function pushStringTag(bytes: number[], name: string, value: string): void {
  bytes.push(TAG_STRING)
  pushName(bytes, name)
  pushString(bytes, value)
}

function pushByteTag(bytes: number[], name: string, value: number): void {
  bytes.push(TAG_BYTE)
  pushName(bytes, name)
  bytes.push(value & 0xff)
}

function pushIntTag(bytes: number[], name: string, value: number): void {
  bytes.push(TAG_INT)
  pushName(bytes, name)
  pushInt32(bytes, value)
}

function pushLongTag(bytes: number[], name: string, value: bigint): void {
  bytes.push(TAG_LONG)
  pushName(bytes, name)
  pushInt64(bytes, value)
}

/**
 * Create a minimal Bedrock level.dat for a supported world generator.
 *
 * Bedrock stores level.dat as an 8-byte little-endian header followed by a
 * little-endian named-root NBT compound. This is kept as a small fallback for
 * runtime tests; native and browser application paths use the Rust-backed
 * implementation exposed by their host adapter.
 */
export function createWorldLevelDat(
  levelName: string,
  generator: 'void' | 'superflat'
): Uint8Array {
  const payload: number[] = [TAG_COMPOUND, 0, 0]
  pushStringTag(payload, 'LevelName', levelName)
  pushLongTag(payload, 'RandomSeed', 0n)
  pushLongTag(payload, 'LastPlayed', 0n)
  pushLongTag(payload, 'Time', 0n)
  pushIntTag(payload, 'StorageVersion', BEDROCK_LEVEL_DAT_STORAGE_VERSION)
  pushIntTag(
    payload,
    'Generator',
    generator === 'void' ? BEDROCK_VOID_GENERATOR : BEDROCK_SUPERFLAT_GENERATOR
  )
  pushIntTag(payload, 'GameType', 1)
  pushIntTag(payload, 'Difficulty', 0)
  pushIntTag(payload, 'SpawnX', 0)
  pushIntTag(payload, 'SpawnY', 64)
  pushIntTag(payload, 'SpawnZ', 0)
  pushByteTag(payload, 'commandsEnabled', 1)
  pushByteTag(payload, 'hasBeenLoadedInCreative', 1)
  if (generator === 'superflat') {
    pushStringTag(payload, 'FlatWorldLayers', STANDARD_SUPERFLAT_LAYERS)
  }
  payload.push(TAG_END)

  const bytes: number[] = []
  pushInt32(bytes, BEDROCK_LEVEL_DAT_STORAGE_VERSION)
  pushInt32(bytes, payload.length)
  bytes.push(...payload)
  return new Uint8Array(bytes)
}
