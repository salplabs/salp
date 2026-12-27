import type { VoxelModelInstance, VoxelModelInstances } from './worldPreview'

/** Group instance records by palette entry, keeping each entry's order. */
export function packModelInstances(instances: readonly VoxelModelInstance[]): VoxelModelInstances {
  const order = instances.map((_, index) => index)
  order.sort(
    (left, right) => instances[left]!.paletteIndex - instances[right]!.paletteIndex || left - right
  )
  const runs: number[] = []
  const cells = new Int16Array(instances.length * 3)
  order.forEach((index, position) => {
    const { x, y, z, paletteIndex } = instances[index]!
    if (runs.at(-2) === paletteIndex) runs[runs.length - 1]!++
    else runs.push(paletteIndex, 1)
    cells.set([x, y, z], position * 3)
  })
  return { runs: Uint32Array.from(runs), cells }
}
