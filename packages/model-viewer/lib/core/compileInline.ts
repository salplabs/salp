import type { IGeoSchema } from '../Schema/Model'
import { compileBedrockGeometry } from './geometryCompiler'

/** Standalone reports have no URL from which to load a compiler worker. */
export async function compileBedrockGeometryAsync(geometry: IGeoSchema) {
  return compileBedrockGeometry(geometry)
}
