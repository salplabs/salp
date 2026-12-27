# Run Salp in a web page

Salp can build a project in the browser. It runs in a module worker and works on a folder that the user picks. [examples/browser-host](../examples/browser-host/index.html) is a complete page. Run `pnpm package:wasm`, then serve the repository root to open it.

1. Call `window.showDirectoryPicker({ mode: 'readwrite' })` in the page.
2. Send the folder to the worker.
3. In the worker, load Salp and its Bedrock data, register the folder and send requests:

```js
import init, {
  dispatch,
  initializeBedrockData,
  registerProjectRoot,
  unregisterProjectRoot
} from '@salpland/salp-wasm/workspace'
import { decodeFrame, encodeFrame } from '@salpland/salp-wasm/frame'
import bedrockDataUrl from '@salpland/salp-wasm/bedrock-data'

await init()
const data = await fetch(bedrockDataUrl)
initializeBedrockData(new Uint8Array(await data.arrayBuffer()))

async function request(domain, request) {
  return decodeFrame(await dispatch(encodeFrame({ domain, request }))).response
}

const path = 'my-project'
registerProjectRoot(path, folder)

const { sessionId } = await request('build', {
  type: 'openSession',
  path,
  options: { mode: 'production' }
})
try {
  const result = await request('build', { type: 'buildSession', sessionId })
  console.log(result.filesWritten, result.warnings)
} finally {
  await request('build', { type: 'disposeSession', sessionId })
  unregisterProjectRoot(path)
}
```

A failed request throws an error with a code, a message and paths.

To build again after a change, keep the session open. Send `applyChanges` with the changed paths, then `buildSession`.

The packaged workspace module has a second file, `salp_wasm_workspace_deferred-<hash>.wasm`, so deploy the whole `generated/workspace` folder. The module loads that file with a blocking request when it first needs it. To avoid the wait, compile `deferredWasmUrl` from `@salpland/salp-wasm/wasm-urls` and pass the result to `provideDeferredModule`.

The workspace module also has the editor features. `@salpland/salp-wasm/world` works the same way for worlds. All requests are defined in `crates/protocol`. Inside this repository, use the generated `ServiceClient` instead of writing requests by hand.
