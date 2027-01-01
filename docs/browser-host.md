# Run Salp in a web page

Salp can build a project in the browser, in a module worker and on a folder that the user selects. [examples/browser-host](../examples/browser-host/index.html) is a complete example. Run `pnpm package:wasm` and serve the repository root to open it.

1. Call `window.showDirectoryPicker({ mode: 'readwrite' })` in the page.
2. Send the folder to the worker.
3. In the [worker](../examples/browser-host/worker.js), load the workspace module and its Bedrock data, then register the folder with `registerProjectRoot`.
4. Send `openSession` with the registered path and pass its `sessionId` to `buildSession`. The worker encodes each request with `encodeFrame` and decodes the response from `dispatch` with `decodeFrame`.
5. Dispose the session when done. Always call `unregisterProjectRoot`, even if opening or disposing the session failed.

If you use the package with a bundler, replace the example's relative imports with the package entries:

```js
import init, {
  dispatch,
  initializeBedrockData,
  registerProjectRoot,
  unregisterProjectRoot
} from '@salplabs/salp-wasm/workspace'
import { decodeFrame, encodeFrame } from '@salplabs/salp-wasm/frame'
import bedrockDataUrl from '@salplabs/salp-wasm/bedrock-data'
```

A failed request throws an error with a code, a message and paths.

For incremental builds, keep the session open, send `applyChanges` with the changed paths, then `buildSession`.

Deploy the JavaScript bindings and `salp_wasm_workspace_bg.wasm` from the same build.

The workspace module also contains the editor features. `@salplabs/salp-wasm/world` provides the same interface for worlds. All requests are defined in `crates/protocol`. Inside this repository, use the generated `ServiceClient`.
