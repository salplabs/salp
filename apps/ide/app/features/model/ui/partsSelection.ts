import type { EffectKind } from '../shortNameRename'
import type { EffectTrack } from '../../shared/effectFirings'
import type { ModelController, ModelPreviewController } from './useModelRuntime'

/** What the inspector and dock show for the Look and Behaviour groups. */
export type LookItem =
  | { kind: 'texture'; name: string }
  | { kind: 'material'; name: string }
  | { kind: 'renderController'; id: string }
  | { kind: 'blockVisual'; id: string }

/** A particle or sound the entity names, picked in Effects. */
export type EffectItem = { kind: EffectKind; name: string }

export type PartsSelection = {
  look: () => LookItem | null
  setLook: (item: LookItem | null) => void
  effect: () => EffectItem | null
  setEffect: (item: EffectItem | null) => void
  controller: () => string | null
  setController: (id: string | null) => void
  /** Tells the artist something, such as why a rename or template did not fit. Null is no news. */
  tell: (message: string | null) => void
}

/** Where the entity names each kind of effect. */
export const EFFECT_TRACKS: Record<EffectKind, EffectTrack> = {
  particle: 'particle_effects',
  sound: 'sound_effects'
}

/** Play a sound event, telling the artist why it cannot play. */
export async function playSound(
  preview: ModelPreviewController,
  identifier: string,
  notice: (message: string | null) => void
) {
  notice(await preview.exposed.playSound(identifier, notice))
}

/** Picking a part always shows the inspector, even after the artist closed it. */
export const revealInspector = (api: ModelController) =>
  api.modelPanelLayout.setOpen('inspector', true)

export const fileName = (path: string) => path.split('/').pop() ?? path

/**
 * Point the inspector at a part, by the kind and the name or identifier in the id of its row. Clips
 * are picked by the heading, which may have to open their file first.
 */
export function showPart(
  { api, selection }: { api: ModelController; selection: PartsSelection },
  kind: string,
  value: string
) {
  if (kind === 'ac') {
    selection.setController(value)
    api.setStudioFocus('behaviour')
  } else if (kind === 'scripts') {
    api.setStudioFocus('scripts')
  } else if (kind === 'fx') {
    const [effect, name] = splitPartId(value)
    selection.setEffect({ kind: effect as EffectKind, name })
    api.setStudioFocus('effects')
  } else {
    if (kind === 'texture') selection.setLook(value ? { kind: 'texture', name: value } : null)
    else if (kind === 'material') selection.setLook({ kind: 'material', name: value })
    else if (kind === 'rc') selection.setLook({ kind: 'renderController', id: value })
    else if (kind === 'bv') selection.setLook({ kind: 'blockVisual', id: value })
    else return
    api.setStudioFocus('look')
  }
}

/** The id of the row that the inspector shows, such as `texture:default` or `rc:controller.render.pig`. */
export function shownPart(
  { api, selection }: { api: ModelController; selection: PartsSelection },
  hasEntity: boolean
): string | null {
  const focus = api.studioFocus()
  if (focus === 'look') {
    const look = selection.look()
    if (!look) return hasEntity ? null : 'texture:'
    if (look.kind === 'renderController') return `rc:${look.id}`
    if (look.kind === 'blockVisual') return `bv:${look.id}`
    return `${look.kind}:${look.name}`
  }
  if (focus === 'motion') {
    const clip = api.animationClips.selectedAnimation
    return clip ? `clip:${clip}` : null
  }
  if (focus === 'behaviour') {
    const controller = selection.controller()
    return controller ? `ac:${controller}` : null
  }
  if (focus === 'effects') {
    const effect = selection.effect()
    return effect ? `fx:${effect.kind}:${effect.name}` : null
  }
  return focus === 'scripts' ? 'scripts' : null
}

/** The kind before the first colon of a row's id, and the rest. */
export function splitPartId(id: string): [kind: string, value: string] {
  const end = id.indexOf(':')
  return end < 0 ? [id, ''] : [id.slice(0, end), id.slice(end + 1)]
}
