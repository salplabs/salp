import chest from '../../../../apps/site/content/guides/existing-addon/model.geo.json'
import { packBlockModel } from '../../../../apps/ide/app/features/voxel-studio/engine/voxelGpuBuffers'
import { compileBedrockGeometry } from '../../../model-viewer/src/core/geometryCompiler'

// Exercise the same packed shape and placement streams as Voxel Studio.
// Use atlas fallback colors to isolate block placement from image loading.
export function blocks(pass) {
  const geo = compileBedrockGeometry(chest['minecraft:geometry'][0])
  const n = geo.positions.length / 3
  const buffer = packBlockModel({
    ...geo,
    slots: new Uint16Array(n),
    colors: new Uint8Array(new Uint32Array(n).fill(0xff2880ff).buffer),
    opaqueCount: geo.indices.length,
    blendedCount: 0
  })
  const shape = pass.shape()
  shape.update(buffer.vertices, buffer.indices)
  const count = 1024
  const batch = shape.instances(-128, -256, -2, count)
  const cells = new Int16Array(3 * count)
  for (let i = 0; i < count; i++) {
    cells[i * 3] = (i % 32) * 8
    cells[i * 3 + 1] = (i >> 5) * 8
  }
  batch.update(cells, 0, cells.length)
  return {
    draw() {
      batch.draw(0, buffer.indices.length, count, false)
    },
    dispose() {
      batch.dispose()
      shape.dispose()
    }
  }
}
