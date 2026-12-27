/// <reference lib="webworker" />
import { isBedrockDataMessage } from './bedrockDataShare'
import { HostFailure } from './protocol'
import { loadWorldWasm } from './wasmArtifacts'
import { reportWorkerPanics } from './workerPanic'
import { createWasmWorkerHandler, replyToWorker, type WorkerCall } from './workerService'

reportWorkerPanics()

const dispatch = createWasmWorkerHandler(loadWorldWasm)
let queue = Promise.resolve()
let minimumGeneration = 0
self.onmessage = (event: MessageEvent<WorkerCall>) => {
  if (isBedrockDataMessage(event.data)) return
  const call = event.data
  const frame = call.kind === 'frame' ? call : undefined
  // Revoke queued loads immediately, before the cancellation request reaches Rust.
  if (frame?.type === 'cancelChunkLoads')
    minimumGeneration = Math.max(minimumGeneration, frame.generation ?? 0)
  queue = queue.then(() =>
    replyToWorker(call, async () => {
      if (frame && frame.domain !== 'world') {
        throw new HostFailure({
          code: 'invalid-input',
          message: 'World worker requires a world service request',
          paths: [],
          causes: []
        })
      }
      if (
        (frame?.type === 'loadChunks' || frame?.type === 'loadRegions') &&
        (frame.generation ?? 0) < minimumGeneration
      ) {
        throw new DOMException('Obsolete world preview generation', 'AbortError')
      }
      return dispatch(call)
    })
  )
}
