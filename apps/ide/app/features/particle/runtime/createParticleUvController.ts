import { untrack, refresh } from '@solidjs/signals'
import { createEffect } from '@solidjs/signals'
import { createSignal, createMemo, onCleanup } from '@solidjs/signals'
import {
  particleFlipbookFrames,
  particleLiteralPair,
  particleUvCellAt,
  particleUvRectFromDrag,
  type ParticleUvRect
} from '@salplabs/editor-particle'
import { viewAssetListener } from '~/workbench/preview/assetListener'
import { assetPathsMatch, resolvePreviewTextureSource } from '~/workbench/preview/assetStore'
import { studioLiteralNumber } from '~/workbench/studio/studioInteractions'
import type { ParticleEffectEdit } from '@salplabs/editor-particle'
import type { ParticleStudio } from './createParticleStudio'
import { createQuietRevision } from './quietRevision'

const UV = '/particle_effect/components/minecraft:particle_appearance_billboard/uv'

/**
 * Texture with the authored UV region drawn on top. Dragging a rectangle sets
 * the static UV or the first flipbook frame in one undo step, mirroring the
 * Snowstorm texture picker while keeping Molang-driven UVs read-only.
 */
export function createParticleUvController(studio: ParticleStudio) {
  const { config, sourceError } = studio.document
  const texturePath = studio.transport.texturePath
  const ctx = {
    get context() {
      return studio.props.context
    },
    get path() {
      return studio.props.path
    }
  }

  const revision = createQuietRevision(() => ctx.context)
  const [imageSize, setImageSize] = createSignal<[number, number] | null>(null)
  // Every edit makes a new configuration; only another texture has to be read again.
  const reference = createMemo(() => config()?.texture)
  const texture = createMemo(
    async () => {
      const texture = reference(),
        context = ctx.context,
        path = ctx.path,
        resolvedPath = texturePath()
      revision()
      if (!texture || !context)
        return {
          url: null,
          error: texture ? null : 'Choose a texture or sprite first.'
        }
      let retired = false
      let release: (() => void) | undefined
      onCleanup(() => {
        retired = true
        release?.()
      })
      try {
        const source = context.assetStore
          ? await context.assetStore.resolveAssetReference(texture, path, resolvedPath)
          : await resolvePreviewTextureSource(context, texture, path, resolvedPath)
        release = source?.release
        if (retired) {
          release?.()
          return { url: null, error: null }
        }
        return source?.url
          ? { url: source.url, error: null }
          : {
              url: null,
              error: `“${texture}” is not a texture file in this project, so its UVs cannot be shown.`
            }
      } catch (error) {
        return { url: null, error: error instanceof Error ? error.message : String(error) }
      }
    },
    { loadingValue: { url: null, error: null } }
  )
  const imageUrl = createMemo(() => texture().url)
  const loadError = createMemo(() => texture().error)
  createEffect(imageUrl, () => {
    setImageSize(null)
  })
  const onAssetChange = viewAssetListener(change => {
    const current = untrack(texturePath)
    if (change.kind === 'texture' && current && assetPathsMatch(change.path, current))
      refresh(texture)
  })
  createEffect(
    () => ctx.context,
    context => context?.subscribeAssetChanges?.(onAssetChange)
  )

  function onImageLoad(event: Event) {
    const image = event.target as HTMLImageElement
    setImageSize([image.naturalWidth, image.naturalHeight])
  }

  const mode = createMemo(() => config()?.textureMode ?? 'full')
  /** Size of the UV coordinate space; Bedrock falls back to the image size. */
  const uvSpace = createMemo<[number, number] | null>(() => {
    const image = imageSize()
    const current = config()
    if (!image || !current) return null
    const authored = particleLiteralPair(current.textureSize)
    return [
      current.textureSizeFromImage[0] || !authored ? image[0] : authored[0],
      current.textureSizeFromImage[1] || !authored ? image[1] : authored[1]
    ]
  })

  const regions = createMemo<{ frames: ParticleUvRect[]; expression: boolean }>(() => {
    const current = config()
    if (!current || mode() === 'full') return { frames: [], expression: false }
    if (mode() === 'animated') {
      const base = particleLiteralPair(current.flipbookBaseUv)
      const size = particleLiteralPair(current.flipbookSizeUv)
      const step = particleLiteralPair(current.flipbookStepUv)
      const maxFrame = studioLiteralNumber(current.flipbookMaxFrame)
      if (!base || !size || !step) return { frames: [], expression: true }
      return {
        frames: particleFlipbookFrames(base, size, step, maxFrame ?? 1),
        expression: maxFrame === null
      }
    }
    const uv = particleLiteralPair(current.textureUv)
    const size = particleLiteralPair(current.textureUvSize)
    if (!uv || !size) return { frames: [], expression: true }
    return { frames: [{ x: uv[0], y: uv[1], width: size[0], height: size[1] }], expression: false }
  })

  function rectStyle(rect: ParticleUvRect) {
    const space = uvSpace()
    if (!space) return {}
    // Negative sizes mirror a frame in Bedrock; draw the covered area.
    const left = Math.min(rect.x, rect.x + rect.width)
    const top = Math.min(rect.y, rect.y + rect.height)
    return {
      left: `${(left / space[0]) * 100}%`,
      top: `${(top / space[1]) * 100}%`,
      width: `${(Math.abs(rect.width) / space[0]) * 100}%`,
      height: `${(Math.abs(rect.height) / space[1]) * 100}%`
    }
  }

  const [surfaceRef, setSurfaceRef] = createSignal<HTMLElement | null>(null)
  const [dragStart, setDragStart] = createSignal<[number, number] | null>(null)
  const [dragCurrent, setDragCurrent] = createSignal<[number, number] | null>(null)
  const draft = createMemo(() => {
    const start = dragStart(),
      end = dragCurrent(),
      image = imageSize(),
      space = uvSpace()
    return start && end && image && space ? particleUvRectFromDrag(start, end, image, space) : null
  })
  const canDrag = createMemo(() =>
    Boolean(
      imageSize() && uvSpace() && !sourceError() && !(mode() !== 'full' && regions().expression)
    )
  )

  function imagePoint(event: PointerEvent): [number, number] | null {
    const surface = surfaceRef()
    const image = imageSize()
    if (!surface || !image) return null
    const rect = surface.getBoundingClientRect()
    return [
      ((event.clientX - rect.left) / rect.width) * image[0],
      ((event.clientY - rect.top) / rect.height) * image[1]
    ]
  }

  function startDrag(event: PointerEvent) {
    if (!canDrag() || event.button !== 0) return
    const point = imagePoint(event)
    if (!point) return
    ;(event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId)
    setDragStart(point)
    setDragCurrent(point)
  }

  function moveDrag(event: PointerEvent) {
    if (!dragStart()) return
    setDragCurrent(imagePoint(event))
  }

  async function endDrag() {
    const start = dragStart()
    const end = dragCurrent()
    let rect = draft()
    setDragStart(null)
    setDragCurrent(null)
    if (!start || !end || !rect) return
    // A click (not a drag) moves the current region to the cell under it, so
    // picking another frame of a sprite sheet keeps its exact size.
    const current = regions().frames[0]
    const clicked = Math.hypot(end[0] - start[0], end[1] - start[1]) < 0.5
    const image = imageSize(),
      space = uvSpace()
    if (clicked && current && image && space) {
      rect = particleUvCellAt(end, [current.width, current.height], image, space) ?? rect
    }
    await commitRegion(rect)
  }

  function cancelDrag() {
    setDragStart(null)
    setDragCurrent(null)
  }

  /** Write the selected region as one history entry. */
  async function commitRegion(rect: ParticleUvRect) {
    const edits: ParticleEffectEdit[] = []
    if (mode() === 'full') edits.push({ kind: 'uvMode', mode: 'static' })
    const set = (pointer: string, value: unknown) => edits.push({ kind: 'set', pointer, value })
    if (mode() === 'animated') {
      set(`${UV}/flipbook/base_UV`, [rect.x, rect.y])
      set(`${UV}/flipbook/size_UV`, [rect.width, rect.height])
    } else {
      set(`${UV}/uv`, [rect.x, rect.y])
      set(`${UV}/uv_size`, [rect.width, rect.height])
    }
    // A full-texture particle has no UV space yet; anchor it to the image.
    const space = uvSpace()
    if (mode() === 'full' && space) {
      set(`${UV}/texture_width`, space[0])
      set(`${UV}/texture_height`, space[1])
    }
    await studio.document.edit({ kind: 'batch', edits }, UV)
  }

  return {
    imageUrl,
    imageSize,
    loadError,
    onImageLoad,
    mode,
    regions,
    rectStyle,
    setSurfaceRef,
    draft,
    startDrag,
    moveDrag,
    endDrag,
    cancelDrag
  }
}
