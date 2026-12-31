import type { FileToClassify } from '@salplabs/protocol'
import { detectRuntimeKind } from './runtimeKind'

async function classifyFiles(files: FileToClassify[]): Promise<(string | null)[]> {
  if (detectRuntimeKind() === 'tauri') {
    const { classifyNativeBedrockFiles } = await import('./tauriAdapter')
    return classifyNativeBedrockFiles(files)
  }
  const { classifyWebBedrockFiles } = await import('./webAdapter')
  return classifyWebBedrockFiles(files)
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

export type VanillaBlockModelCatalog = {
  /** Placed-block geometry keyed by model name. */
  geometries: Record<string, unknown>
  /** Geometry plus default texture slots keyed by template name. */
  templates: Record<string, unknown>
}

let vanillaBlockModels: Promise<VanillaBlockModelCatalog> | null = null

/**
 * Vanilla non-cube block geometry from the bundled Rust data. The catalog is
 * static for the life of the app, so it is fetched once; a failed fetch is not
 * cached.
 */
export function requestVanillaBlockModels(): Promise<VanillaBlockModelCatalog> {
  if (!vanillaBlockModels) {
    const request = (async () => {
      if (detectRuntimeKind() === 'tauri') {
        const { nativeVanillaBlockModels } = await import('./tauriAdapter')
        return nativeVanillaBlockModels()
      }
      const { vanillaWebBlockModels } = await import('./webAdapter')
      return vanillaWebBlockModels()
    })()
    vanillaBlockModels = request
    request.catch(() => {
      if (vanillaBlockModels === request) vanillaBlockModels = null
    })
  }
  return vanillaBlockModels
}
