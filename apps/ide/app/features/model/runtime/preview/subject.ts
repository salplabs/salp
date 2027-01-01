import { createSignal } from '@solidjs/signals'
import type { GeometryEntry } from '@salplabs/editor-model'
import type { BlockStateDefinition } from '../../blockPreview'
import type { AttachablePreviewContext, GroupedGeometryEntry } from '../../types'
import type { ModelPreviewPanelProps } from './types'

/** Stands in for the model while only overlays are drawn. */
export const EMPTY_GEOMETRY: GeometryEntry = {
  description: {
    identifier: 'geometry.server-entity-overlay',
    texture_width: 1,
    texture_height: 1
  },
  bones: []
}

/** What the open file shows: the geometries and textures found for it, and the chosen ones. */
export function createPreviewSubject(props: ModelPreviewPanelProps) {
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal<string | null>(null)
  const [status, setStatus] = createSignal<string | null>(null)
  /** Why a preview that may stay empty (`allowEmptyModel`) draws no model. */
  const [undrawnReason, setUndrawnReason] = createSignal<string | null>(null)
  const [geometry, setGeometry] = createSignal<GeometryEntry | null>(null)
  const [groupedGeometries, setGroupedGeometries] = createSignal<GroupedGeometryEntry[]>([])
  const [connectedGeometries, setConnectedGeometries] = createSignal<string[]>([])
  const [selectedGeometry, setSelectedGeometry] = createSignal<string | null>(null)
  const [connectedTextures, setConnectedTextures] = createSignal<string[]>([])
  const [selectedTexture, setSelectedTexture] = createSignal<string | null>(null)
  /** The authored format of a geometry read from its file. */
  const [loadedFormat, setLoadedFormat] = createSignal<string | null>(null)
  /** While the block's states or look draw another geometry than the one open in the editor. */
  const [blockDrawsOther, setBlockDrawsOther] = createSignal(false)
  const [blockDefinition, setBlockDefinition] = createSignal<{
    identifier: string
    states: BlockStateDefinition[]
  } | null>(null)
  /** The materials of the open block. */
  const [blockContext, setBlockContext] = createSignal<AttachablePreviewContext | null>(null)
  /** The geometry on the stage, live edits included. */
  let drawnGeometry: GeometryEntry | null = null

  /** The path whose biome tints apply. */
  const tintedPath = () => selectedTexture() ?? props.textureOverride ?? props.path
  /** The materials a geometry is drawn with. */
  const materialsOf = (geometryId: string | null | undefined) =>
    props.attachableContext ??
    blockContext() ??
    groupedGeometries().find(entry => entry.geometryId === geometryId)?.attachableContext
  function choose(
    geometries: string[],
    geometry: string | null,
    textures: string[],
    texture: string | null
  ) {
    setConnectedGeometries(geometries)
    setSelectedGeometry(geometry)
    setConnectedTextures(textures)
    setSelectedTexture(texture)
  }
  function forgetChoice() {
    setGroupedGeometries([])
    choose([], null, [], null)
  }
  return {
    loading,
    setLoading,
    error,
    setError,
    status,
    setStatus,
    undrawnReason,
    setUndrawnReason,
    geometry,
    setGeometry,
    drawnGeometryNow: () => drawnGeometry,
    setDrawnGeometry(next: GeometryEntry | null) {
      drawnGeometry = next
    },
    groupedGeometries,
    setGroupedGeometries,
    connectedGeometries,
    setConnectedGeometries,
    selectedGeometry,
    setSelectedGeometry,
    connectedTextures,
    setConnectedTextures,
    selectedTexture,
    setSelectedTexture,
    loadedFormat,
    setLoadedFormat,
    blockDrawsOther,
    setBlockDrawsOther,
    blockDefinition,
    setBlockDefinition,
    blockContext,
    setBlockContext,
    tintedPath,
    materialsOf,
    choose,
    forgetChoice
  }
}
export type PreviewSubject = ReturnType<typeof createPreviewSubject>
