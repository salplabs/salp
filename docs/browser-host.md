# Run Salp in a web page

Salp can build a project in the browser, in a module worker and on a folder that the user selects. [examples/browser-host](../examples/browser-host/index.html) is a complete example. Run `pnpm package:wasm` and serve the repository root to open it.

1. Call `window.showDirectoryPicker({ mode: 'readwrite' })` in the page.
2. Send the folder to the worker.
3. In the worker, load Salp and its Bedrock data, register the folder and send requests:

```js
import init, {
  dispatch,
  initializeBedrockData,
  registerProjectRoot,
  unregisterProjectRoot
} from '@salplabs/salp-wasm/workspace'
import { decodeFrame, encodeFrame } from '@salplabs/salp-wasm/frame'
import bedrockDataUrl from '@salplabs/salp-wasm/bedrock-data'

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

For incremental builds, keep the session open, send `applyChanges` with the changed paths, then `buildSession`.

Deploy the JavaScript bindings and `salp_wasm_workspace_bg.wasm` from the same build.

The workspace module also contains the editor features. `@salplabs/salp-wasm/world` provides the same interface for worlds. All requests are defined in `crates/protocol`. Inside this repository, use the generated `ServiceClient`.
