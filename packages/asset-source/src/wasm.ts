/** Compile a module that a build step embedded as base64. */
export function compileEmbedded(base64: string): WebAssembly.Module {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i)
  return new WebAssembly.Module(bytes)
}

/** Compile a served module. Some embedded protocols omit the WASM MIME type. */
export async function compileAsset(url: URL): Promise<WebAssembly.Module> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`${url.pathname} is unavailable: ${response.status}`)
  return response.headers.get('Content-Type')?.toLowerCase() === 'application/wasm' &&
    WebAssembly.compileStreaming
    ? WebAssembly.compileStreaming(response)
    : WebAssembly.compile(await response.arrayBuffer())
}
