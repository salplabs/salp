// Build a Blockbench project into the geometry, textures and animations it
// holds. The `.bbmodel` itself never reaches the pack; its files are virtual
// build inputs, so client entities can reference the geometry, textures and
// animations, with completion and diagnostics, before anything is exported.

import { createVirtualFile, omitFile, type Loader } from '@salplabs/build'
import { unwrapBBModel } from '../bbmodel'

export const load: Loader = (path, source, options) => {
  if (typeof source !== 'string') throw new Error(`${path} is not a Blockbench project`)
  for (const file of unwrapBBModel(path, source, {
    textures: options.textures !== false,
    animations: options.animations !== false
  })) {
    createVirtualFile(file.path, file.content)
  }
  omitFile()
  return {}
}
