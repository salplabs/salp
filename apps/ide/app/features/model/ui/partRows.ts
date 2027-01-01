import { EFFECT_TRACKS } from '@salplabs/editor-model'
import { createMemo } from 'solid-js'
import type { MenuItem, OutlineNavAction, OutlineNavGroup } from '@salplabs/ui'
import type { EffectKind } from '../shortNameRename'
import type { EntityParts } from './entityParts'
import type { PartActions } from './partActions'
import { fileName } from './partsSelection'
import type { ModelController, ModelPreviewController } from './useModelRuntime'

/** A header's add button, or a menu of what it can add. */
const add = (label: string, run: () => void): OutlineNavAction => ({
  label,
  tooltip: 'Add',
  onSelect: run
})
export const addMenu = (label: string, items: readonly MenuItem[]): OutlineNavAction => ({
  label,
  tooltip: 'Add',
  menu: [items]
})

/** Whether the timeline plays the clip, and it isn't paused. */
export const timelinePlays = ({ animationPlayback }: ModelController, id: string) =>
  animationPlayback.isClipMarkedPlaying(id) && !animationPlayback.isClipPaused(id)

/** The rows of Parts. Their ids carry their kind, see `shownPart`. */
export function createPartRows(
  props: { api: ModelController; preview: ModelPreviewController },
  { entity, parts }: { entity: EntityParts; parts: PartActions }
) {
  const exposed = () => props.preview.exposed
  const clips = () => props.api.animationClips
  const lookGroups = createMemo<OutlineNavGroup[]>(() => {
    const declared = entity.description()
      ? entity.named('textures').map(([name, path]) => ({
          id: `texture:${name}`,
          label: name,
          icon: 'image',
          iconTone: 'muted' as const,
          description: path
        }))
      : []
    // Without a declared texture, one row still opens the UV map, where a template can start one.
    const path = props.api.resolveTextureFilePath()
    const textures = declared.length
      ? declared
      : [
          {
            id: 'texture:',
            label: path ? fileName(path) : 'No texture',
            icon: 'image',
            iconTone: 'muted' as const,
            ...(path ? {} : { description: 'Make one from a UV template' })
          }
        ]
    const materials = entity.named('materials').map(([name, material]) => ({
      id: `material:${name}`,
      label: name,
      icon: 'palette',
      iconTone: 'muted' as const,
      description: material || 'No material yet'
    }))
    return [
      { id: 'textures', label: 'Textures', items: textures },
      {
        id: 'materials',
        label: 'Materials',
        ...(parts.canEdit() ? { action: add('Add material', parts.addMaterial) } : {}),
        items: materials
      }
    ].filter(group => group.items.length || ('action' in group && group.action))
  })
  // Render controllers draw in the order the entity lists them.
  const drawOrder = createMemo<OutlineNavGroup[]>(() => [
    {
      id: 'render-controllers',
      items: entity.controllerEntries().map(({ id }) => ({
        id: `rc:${id}`,
        label: id.replace(/^controller\.render\./, ''),
        icon: 'layers',
        iconTone: 'muted' as const,
        description: id
      }))
    }
  ])
  const motionGroups = createMemo<OutlineNavGroup[]>(() => {
    const clipItem = (id: string, label: string) => {
      const timeline = timelinePlays(props.api, id)
      const play = exposed().activeClips().includes(id)
      return {
        id: `clip:${id}`,
        label,
        icon: timeline || play ? 'play' : 'film',
        iconTone: (clips().selectedAnimation === id && clips().animationDirty
          ? 'warning'
          : timeline || play
            ? 'primary'
            : 'muted') as 'warning' | 'muted' | 'primary',
        ...(timeline || play
          ? { count: timeline ? 'Playing' : 'Running', countTone: 'primary' as const }
          : {}),
        description: timeline
          ? `${id}, playing in the timeline`
          : play
            ? `${id}, running in Play`
            : id
      }
    }
    // An entity lists the clips it names; a bare geometry lists its animation file's.
    const motion = entity.description()
      ? entity.namedClips().map(([name, id]) => clipItem(id, name))
      : clips().animationIds.map((id: string) => clipItem(id, clips().shortClipLabel(id)))
    const scriptsRow = {
      id: 'scripts',
      label: 'Scripts',
      icon: 'scroll-text',
      iconTone: 'muted' as const,
      description: 'What the entity plays and the Molang it runs'
    }
    const behaviour = entity.controllers().map(([name, id]) => ({
      id: `ac:${id}`,
      label: name,
      icon: 'workflow',
      iconTone: 'muted' as const,
      count: exposed().controllerStates()[id],
      countTone: 'primary' as const,
      description: id
    }))
    const effects = (kind: EffectKind) =>
      entity.named(EFFECT_TRACKS[kind]).map(([name, id]) => ({
        id: `fx:${kind}:${name}`,
        label: name,
        icon: kind === 'particle' ? 'sparkles' : 'volume-2',
        iconTone: 'muted' as const,
        description: id || 'No identifier yet'
      }))
    const editable = parts.canEdit()
    const motionAction: OutlineNavAction | undefined = editable
      ? addMenu('Add animation', [...parts.partItems('animation'), ...parts.clipItems()])
      : clips().animationDocument
        ? add('Add clip', () => void parts.addClip())
        : undefined
    return [
      { id: 'motion', label: 'Motion', action: motionAction, items: motion },
      ...(entity.description()
        ? [
            {
              id: 'behaviour',
              label: 'Behaviour',
              ...(editable
                ? {
                    action: addMenu(
                      'Add animation controller',
                      parts.partItems('animationController')
                    )
                  }
                : {}),
              items: [scriptsRow, ...behaviour]
            },
            ...(['particle', 'sound'] as const).map(kind => ({
              id: `effects-${kind}`,
              label: kind === 'particle' ? 'Particles' : 'Sounds',
              ...(editable
                ? {
                    action: add(
                      kind === 'particle' ? 'Add particle effect' : 'Add sound effect',
                      () => parts.addEffect(kind)
                    )
                  }
                : {}),
              items: effects(kind)
            }))
          ]
        : [])
    ].filter(group => group.items.length || group.action)
  })

  return { lookGroups, drawOrder, motionGroups }
}
