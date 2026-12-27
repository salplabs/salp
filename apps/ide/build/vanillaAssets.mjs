/** Keep Mojang vanilla renderer assets out of the checkout, Bedrock data and build outputs. */
import { existsSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { walkFiles } from './files.mjs'

const ROOT = fileURLToPath(new URL('../../../', import.meta.url))

export const RETIRED_SNAPSHOTS = ['crates/bedrock/bedrock_data/world', 'apps/ide/public/world']
const VANILLA_FILE =
  /^(?:blocks\.json|.*(?:^|\/)(?:world\/vanilla\/.*|resource_pack\/.*|textures\/(?:blocks|entity)\/.+\.(?:png|tga)|textures\/terrain_texture\.jsonc?))$/i

const posix = (root, path) => relative(root, path).split(sep).join('/')

/**
 * Vanilla textures and block catalogs are read on demand from the cached
 * Mojang source, so none may be checked in, packaged or emitted.
 */
export function vanillaAssetFailures({
  root = ROOT,
  source = join(root, 'crates/bedrock/bedrock_data'),
  outputs = []
} = {}) {
  const failures = RETIRED_SNAPSHOTS.filter(path => existsSync(join(root, path))).map(
    path => `retired vanilla snapshot exists: ${path}`
  )
  if (existsSync(source)) {
    for (const path of walkFiles(source).map(path => posix(source, path))) {
      if (path.startsWith('world/') || VANILLA_FILE.test(path))
        failures.push(`Bedrock data holds vanilla asset: ${path}`)
    }
  }
  for (const output of outputs) {
    if (!existsSync(output) || !statSync(output).isDirectory()) {
      failures.push(`missing build output: ${output}`)
      continue
    }
    if (existsSync(join(output, 'world')))
      failures.push(`build output emits world assets: ${join(output, 'world')}`)
    for (const path of walkFiles(output).map(path => posix(output, path))) {
      if (VANILLA_FILE.test(path)) failures.push(`build output emits vanilla asset: ${path}`)
    }
  }
  return failures
}

export function checkNoVanillaAssets(options) {
  const failures = vanillaAssetFailures(options)
  if (failures.length) throw new Error(failures.join('\n'))
}
