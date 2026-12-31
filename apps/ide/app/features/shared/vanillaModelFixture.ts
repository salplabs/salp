import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { loadVanillaModelCatalog } from './vanillaModelCatalog'

const FILE = '../../../../../packages/data/source/bedrock/studio/voxel/blockModels.json'

/** Test stand-in for the language service: serves the bundled Rust-owned JSON from disk. */
export function loadVanillaModelFixture(): Promise<void> {
  return loadVanillaModelCatalog(async () =>
    JSON.parse(readFileSync(fileURLToPath(new URL(FILE, import.meta.url)), 'utf8'))
  )
}
