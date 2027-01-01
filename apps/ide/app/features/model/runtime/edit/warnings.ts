import { createMemo } from '@solidjs/signals'
import { isFaceUv } from '@salplabs/editor-model'
import { plainGeometry } from '../geometryDraft'
import type { ModelEditState } from './state'

/** What the file has that the studio can't draw or read. */
export function createGeometryWarnings({ document, selection, previewRef }: ModelEditState) {
  /** All bones, to look through and not to change. */
  const bones = () => plainGeometry(selection.bones())
  return {
    geometryDiagnostics: createMemo(() => document()?.diagnostics ?? []),
    unsupportedPolyMesh: createMemo(() =>
      bones().some(bone => Boolean(bone.extras?.poly_mesh || bone.extras?.texture_meshes))
    ),
    /** The material instances faces name that the stage cannot draw, so they show another texture. */
    missingMaterialInstances: createMemo(() => {
      const drawn = previewRef()?.drawnMaterialInstances?.()
      if (!drawn) return []
      const named = bones().flatMap(bone =>
        bone.cubes.flatMap(cube =>
          isFaceUv(cube.uv)
            ? Object.values(cube.uv).flatMap(face => face?.material_instance || [])
            : []
        )
      )
      // The stage draws a block's `*` instance as its default.
      const draws = (name: string) => drawn.includes(name === '*' ? 'default' : name)
      return [...new Set(named)].filter(name => !draws(name)).sort()
    })
  }
}
