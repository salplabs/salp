// Self-contained reports, tests and other hosts have no asset server.
import { compilerBytes } from './generated/compiler'
export function previewCompilerModule() {
  const binary = atob(compilerBytes)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i)
  return new WebAssembly.Module(bytes)
}
