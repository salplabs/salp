/// <reference lib="webworker" />
import { isBedrockDataMessage } from './bedrockDataShare'
import { loadWorkspaceWasm, loadWorldWasm } from './wasmArtifacts'
import { reportWorkerPanics } from './workerPanic'
import { createWasmWorkerHandler, replyToWorker, type WorkerCall } from './workerService'

reportWorkerPanics()

// Deployment selects an artifact; the generated request owns every domain operation.
const dispatch = createWasmWorkerHandler(async request =>
  !request || request.domain === 'world' ? loadWorldWasm() : loadWorkspaceWasm()
)
self.onmessage = (event: MessageEvent<WorkerCall>) => {
  if (!isBedrockDataMessage(event.data)) void replyToWorker(event.data, () => dispatch(event.data))
}
