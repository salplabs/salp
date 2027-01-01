import { EFFECT_TRACKS } from '@salplabs/editor-model'
import { type MenuItem } from '@salplabs/ui'
import { setDescriptionValue } from '../entityDescriptionEdits'
import type { NewPartKind } from '../modelSetup'
import type { EffectKind } from '../shortNameRename'
import { sameDocumentPath } from '~/workbench/editor/documentIdentity'
import { entityDescription } from './entityParts'
import { isObject, type Json } from './ModelLookShared'
import { PART_LABELS, type SetupCardState } from './ModelSetup'
import { fileName, showPart, type PartsSelection } from './partsSelection'
import type { ModelController, ModelPreviewController } from './useModelRuntime'

/**
 * What adds a part to the model, shared by the Add menu and the group
 * headers of Parts, so both make the same part the same way.
 */
export function createPartActions(props: {
  api: ModelController
  preview: ModelPreviewController
  selection: PartsSelection
  setup?: SetupCardState
}) {
  const exposed = () => props.preview.exposed
  const clips = () => props.api.animationClips
  const description = () => entityDescription(props.preview)
  const notify = (message: string | null) => props.selection.tell(message)
  /** Whether the entity's own files can gain parts. */
  const canEdit = () => !!description() && exposed().canWriteProject()
  const template = async (id: 'locomotion' | 'variant-skins') =>
    notify(await exposed().applyTemplate(id))

  /**
   * A clip in the animation file the timeline has open. An entity's clip is
   * named after it, free across the project and not only in this file, and
   * the entity names it.
   */
  const addClip = async () => {
    const base = description() ? exposed().newPartTarget('animation')?.base : undefined
    notify(null)
    let id = base
    if (base) {
      const known = new Set(await exposed().identifiersOf('clientAnimation'))
      for (let index = 2; id && known.has(id); index++) id = `${base}_${index}`
    }
    props.api.setStudioFocus('motion')
    const added = clips().createAnimationClip(id, { loop: !!base })
    if (added && description())
      notify(await exposed().nameClip(added, added.split('.').pop() ?? added))
  }
  /** Whether the timeline has the file open that a new animation of the entity goes into. */
  const ownFileOpen = () => {
    const target = exposed().newPartTarget('animation')
    return (
      !!target &&
      !!clips().animationDocument &&
      sameDocumentPath(target.path, clips().activeAnimationPath)
    )
  }
  /** A new animation, controller or render controller, shown once the entity has it. */
  const addPart = async (kind: NewPartKind) => {
    // Added in the timeline when it has that file open, so it shows the clip and keeps the
    // edits it holds.
    if (kind === 'animation' && ownFileOpen()) return addClip()
    const result = await exposed().addPart(kind)
    if ('error' in result) return notify(result.error)
    notify(null)
    if (kind === 'renderController') {
      showPart(props, 'rc', result.id)
    } else if (kind === 'animationController') {
      showPart(props, 'ac', result.id)
    } else {
      props.api.setStudioFocus('motion')
      await clips().selectAnimationFile(result.path)
      if (clips().animationIds.includes(result.id)) clips().onAnimateClipChange(result.id)
      else notify(`Added ${result.id} to ${fileName(result.path)}; open that file to edit it.`)
    }
  }
  /**
   * Adding a clip to the open animation file. An entity has it only while that
   * is another project file than its own, which New animation adds to.
   */
  const clipItems = (): MenuItem[] => {
    const path = clips().animationDocument ? clips().activeAnimationPath : null
    if (canEdit() && (!path || path.startsWith('__vanilla__/') || ownFileOpen())) return []
    return [
      {
        id: 'clip',
        label: canEdit() && path ? `Clip in ${fileName(path)}` : 'Clip',
        iconName: 'film',
        disabled: !path,
        onSelect: () => void addClip()
      }
    ]
  }
  const addMaterial = () => {
    const taken = isObject(description()?.materials) ? (description()!.materials as Json) : {}
    let name = 'material'
    for (let index = 2; name in taken; index++) name = `material_${index}`
    void exposed()
      .editEntity(text => setDescriptionValue(text, ['materials', name], 'entity_alphatest'))
      .then(notice => {
        notify(notice)
        if (notice) return
        showPart(props, 'material', name)
      })
  }
  const addEffect = (kind: EffectKind) => {
    const track = EFFECT_TRACKS[kind]
    const taken = isObject(description()?.[track]) ? (description()![track] as Json) : {}
    let name: string = kind
    for (let index = 2; name in taken; index++) name = `${kind}_${index}`
    void exposed()
      .editEntity(text => setDescriptionValue(text, [track, name], ''))
      .then(notice => {
        notify(notice)
        if (notice) return
        showPart(props, 'fx', `${kind}:${name}`)
      })
  }
  /** New, the kind's ready-made ones, and an existing one to link. */
  const partItems = (kind: NewPartKind): MenuItem[] => [
    {
      id: `new-${kind}`,
      label: `New ${PART_LABELS[kind].one}`,
      iconName: 'plus',
      onSelect: () => void addPart(kind)
    },
    ...(kind === 'animationController'
      ? [
          {
            id: 'locomotion',
            label: 'Walk/idle controller',
            description: 'States that play walk while moving, idle otherwise',
            iconName: 'footprints',
            onSelect: () => void template('locomotion')
          }
        ]
      : kind === 'renderController'
        ? [
            {
              id: 'variant-skins',
              label: 'Variant skins',
              description: 'Every texture as a skin picked by query.variant',
              iconName: 'layers',
              onSelect: () => void template('variant-skins')
            }
          ]
        : []),
    {
      id: `link-${kind}`,
      label: 'Existing…',
      iconName: 'link',
      onSelect: () => props.setup?.setCard({ link: kind })
    }
  ]
  return {
    canEdit,
    addPart,
    addClip,
    clipItems,
    addMaterial,
    addEffect,
    partItems
  }
}
export type PartActions = ReturnType<typeof createPartActions>
