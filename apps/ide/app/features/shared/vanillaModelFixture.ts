import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { loadVanillaModelCatalog } from './vanillaModelCatalog'

const DIRECTORY = '../../../../../packages/data/source/bedrock/studio/voxel/'

function read(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(fileURLToPath(new URL(DIRECTORY + name, import.meta.url)), 'utf8'))
}

/** Test stand-in for the language service: serves the bundled Rust-owned JSON from disk. */
export function loadVanillaModelFixture(): Promise<void> {
  return loadVanillaModelCatalog(async () => ({
    geometries: read('blockModels.json'),
    templates: read('specialModels.json')
  }))
}
