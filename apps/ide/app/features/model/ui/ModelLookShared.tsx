import { type Jsonc } from '@salplabs/json-source'
import { createEffect, createMemo, createSignal, untrack } from 'solid-js'
import { MediaThumb, whileShown } from '@salplabs/ui'
import type { RenderControllerEdits, RenderControllerModel } from '@salplabs/editor-model'
import { shallowEqual } from '~/shared/shallowEqual'
import type { ModelPreviewController } from './useModelRuntime'

export type Json = Record<string, unknown>
export const isObject = (value: unknown): value is Json =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/** `Texture.base` → `base`, as Molang reads resource names. */
export const resourceName = (entry: unknown) =>
  typeof entry === 'string'
    ? (/^\s*\w+\.([\w.]+)\s*$/.exec(entry)?.[1]?.toLowerCase() ?? null)
    : null
export const definedAs = (entries: Json, name: string | null) =>
  name ? Object.entries(entries).find(([key]) => key.toLowerCase() === name)?.[1] : undefined

/** A texture file's thumbnail, loaded and released with the row showing it. */
export function TextureThumb(props: { preview: ModelPreviewController; path: string | null }) {
  const [url, setUrl] = createSignal<string | null>(null)
  const ready = whileShown(() => props.preview.exposed.projectIndexReady?.() ?? true)
  createEffect(
    () => ({ path: props.path, ready: ready() }),
    ({ path }) => {
      let release: (() => void) | undefined
      let alive = true
      if (path)
        void untrack(() => props.preview.exposed.textureThumbnail(path)).then(result => {
          if (!alive) return result?.release()
          release = result?.release
          setUrl(result?.url ?? null)
        })
      return () => {
        alive = false
        release?.()
      }
    }
  )
  return <MediaThumb src={url()} icon="image" pixelated class="size-9 shrink-0 rounded" />
}

/**
 * One card of the Look panel: a render controller, or one of a block's
 * visuals. Its sections read it and change its file through this.
 */
export type LookCard = {
  preview: ModelPreviewController
  id: string
  /** The bones of the model shown now. */
  bones: () => readonly string[]
  /** Whether its file can change from here. */
  editable: () => boolean
  /** Its file, so Molang fields complete in its scope. */
  filePath: () => string | undefined
  /** Change its file (`change` gets the text now, null when it does not fit); one undo step. */
  change: (change: (text: Jsonc) => Jsonc | null) => void
  /** A condition's value now: true, false, or null when it does not evaluate. */
  truth: (expression: string | boolean | null | undefined) => boolean | null
}

/** One render controller as the Look panel's sections edit it. */
export type LookController = LookCard & {
  /** The controller as the entity reads it. */
  model: () => RenderControllerModel
  /** The controller's JSON as the entity reads it. */
  controller: () => Json
  /** Change the controller through its edits; one undo step. */
  edit: (change: (edits: RenderControllerEdits, text: Jsonc) => Jsonc | null) => void
  /** The entity's short names (`default`) for each resource kind, to what they name. */
  textures: () => Json
  geometries: () => Json
  materials: () => Json
}

/** The entity's short names of a resource kind as Molang reads them (`Texture.default`). */
export function resourceOptions(prefix: string, entries: Json) {
  return Object.keys(entries).map(name => ({
    value: `${prefix}.${name}`,
    label: `${prefix}.${name}`
  }))
}

/** The bones of the model shown now, by name; follows the model as it loads and changes. */
export function useBoneNames(preview: ModelPreviewController) {
  return createMemo<readonly string[]>(() => preview.exposed.boneNames(), { equals: shallowEqual })
}
