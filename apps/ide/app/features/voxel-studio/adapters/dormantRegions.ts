import type { WorldRegionMesh } from '@salplabs/ide-runtime/protocol'

const DORMANT_BUDGET_BYTES = 192 * 1024 * 1024

export type RegionMeshes = Map<number | undefined, WorldRegionMesh>

function meshBytes(mesh: WorldRegionMesh): number {
  return (
    mesh.quads.byteLength +
    (mesh.modelInstances?.runs.byteLength ?? 0) +
    (mesh.modelInstances?.cells.byteLength ?? 0)
  )
}

function regionBytes(meshes: RegionMeshes) {
  let bytes = 0
  for (const mesh of meshes.values()) bytes += meshBytes(mesh)
  return bytes
}

export function createDormantRegions() {
  const dormant = new Map<string, RegionMeshes>()
  let dormantBytes = 0
  function take(key: string) {
    const meshes = dormant.get(key)
    if (meshes) {
      dormant.delete(key)
      dormantBytes -= regionBytes(meshes)
    }
    return meshes
  }

  function keep(key: string, meshes: RegionMeshes) {
    dormant.set(key, meshes)
    dormantBytes += regionBytes(meshes)
    while (dormantBytes > DORMANT_BUDGET_BYTES) {
      const oldest = dormant.keys().next().value as string | undefined
      if (oldest === undefined) break
      take(oldest)
    }
  }

  return {
    keep,
    take,
    get megabytes() {
      return Math.round(dormantBytes / 1024 / 1024)
    },
    clear() {
      dormant.clear()
      dormantBytes = 0
    }
  }
}
