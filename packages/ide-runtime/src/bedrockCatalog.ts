import type { FileToClassify } from '@salplabs/protocol'
import { statelessRequest } from './runtimeService'

async function classifyFiles(files: FileToClassify[]): Promise<(string | null)[]> {
  return (await statelessRequest({ domain: 'language', request: { type: 'classifyFiles', files } }))
    .kinds
}

let batch: { files: FileToClassify[]; kinds: Promise<(string | null)[]> } | null = null

/**
 * Classify a project path with Rust's `BedrockCatalog::classify`.
 *
 * Both hosts call the same Rust implementation: Tauri through an invoke
 * command and web through the bundled Salp WASM module. Files asked for in one
 * tick, like a rendered explorer's, share a request.
 */
export async function classifyBedrockFile(path: string, source = ''): Promise<string | null> {
  if (!batch) {
    const files: FileToClassify[] = []
    const kinds = Promise.resolve().then(() => {
      batch = null
      return classifyFiles(files)
    })
    batch = { files, kinds }
  }
  const { files, kinds } = batch
  const index = files.push({ path, source }) - 1
  return (await kinds)[index] ?? null
}

let vanillaBlockModels: Promise<Record<string, unknown>> | null = null

/**
 * The shapes of vanilla blocks by name, from the bundled `blockModels.json`. The catalog is
 * static for the life of the app, so it is fetched once; a failed fetch is not
 * cached.
 */
export function requestVanillaBlockModels(): Promise<Record<string, unknown>> {
  if (!vanillaBlockModels) {
    const request = statelessRequest({
      domain: 'language',
      request: { type: 'vanillaBlockModels' }
    }).then(result => result.models)
    vanillaBlockModels = request
    request.catch(() => {
      if (vanillaBlockModels === request) vanillaBlockModels = null
    })
  }
  return vanillaBlockModels
}
