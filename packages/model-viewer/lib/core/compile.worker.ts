/// <reference lib="webworker" />
import { compileBedrockGeometry } from './geometryCompiler'
import { compiledTransfers } from './compiledTransfers'
import type { IGeoSchema } from '../Schema/Model'

self.onmessage = (event: MessageEvent<{ id: number; geometry: IGeoSchema }>) => {
  try {
    const compiled = compileBedrockGeometry(event.data.geometry)
    self.postMessage({ id: event.data.id, ok: true, compiled }, compiledTransfers(compiled))
  } catch (cause) {
    self.postMessage({
      id: event.data.id,
      ok: false,
      error: cause instanceof Error ? cause.message : String(cause)
    })
  }
}
