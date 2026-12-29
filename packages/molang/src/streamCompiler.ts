// The IDE serves an asset. Some embedded protocols omit the WASM MIME type.
const response = await fetch(new URL('./generated/compiler.wasm', import.meta.url))
if (!response.ok) throw Error('Molang compiler unavailable: ' + response.status)
const module =
  response.headers.get('Content-Type')?.toLowerCase() === 'application/wasm' &&
  WebAssembly.compileStreaming
    ? await WebAssembly.compileStreaming(response)
    : await WebAssembly.compile(await response.arrayBuffer())
export const previewCompilerModule = () => module
