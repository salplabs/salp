import { readFile } from 'node:fs/promises'
import dataUrl from '../../generated/data/bedrock-data.js'
export async function initializeBedrockData(module) {
  module.initializeBedrockData(await readFile(new URL(dataUrl)))
}

export async function loadBuild() {
  const directory = new URL('../../generated/workspace/', import.meta.url)
  const build = await import(new URL('salp_wasm_workspace.js', directory))
  await build.default({
    module_or_path: await readFile(new URL('salp_wasm_workspace_bg.wasm', directory))
  })
  await initializeBedrockData(build)
  return build
}
