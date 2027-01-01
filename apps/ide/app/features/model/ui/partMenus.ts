import { EFFECT_TRACKS } from '@salplabs/editor-model'
import type { MenuItem } from '@salplabs/ui'
import { setDescriptionValue } from '../entityDescriptionEdits'
import type { EffectKind } from '../shortNameRename'
import type { EntityParts } from './entityParts'
import { type InspectorHeading } from './ModelInspectorHeading'
import { timelinePlays } from './partRows'
import { playSound, showPart, splitPartId, type PartsSelection } from './partsSelection'
import type { ModelController, ModelPreviewController } from './useModelRuntime'

type MenuGroups = (readonly MenuItem[])[]

/** The menu of each row of Parts, by the kind in the row's id. */
export function createPartMenus(
  props: {
    api: ModelController
    preview: ModelPreviewController
    selection: PartsSelection
    heading: InspectorHeading
    openFile: (path: string, openerId: string) => void
  },
  { entity, select }: { entity: EntityParts; select: (id: string) => void }
) {
  const exposed = () => props.preview.exposed
  const clips = () => props.api.animationClips
  const playback = () => props.api.animationPlayback
  const tell = (message: string | null) => props.selection.tell(message)

  const copy = (text: string): MenuItem => ({
    id: 'copy',
    label: 'Copy identifier',
    iconName: 'copy',
    onSelect: () => void navigator.clipboard?.writeText(text)
  })
  const open = (run: () => void, label = 'Open file'): MenuItem => ({
    id: 'open',
    label,
    iconName: 'external-link',
    onSelect: run
  })
  /** Renames in the inspector's heading, which shows the part first. */
  const rename = (id: string, name: string): MenuItem => ({
    id: 'rename',
    label: 'Rename',
    iconName: 'pencil',
    disabled: !exposed().canWriteProject(),
    onSelect: () => {
      select(id)
      props.heading.startRename(name)
    }
  })
  /** Removes what the path names in the entity's description. */
  const remove = (
    path: () => (string | number)[] | null,
    label = 'Remove',
    iconName = 'trash-2'
  ): MenuItem => ({
    id: 'remove',
    label,
    iconName,
    danger: true,
    disabled: !exposed().canWriteProject(),
    onSelect: () => {
      const target = path()
      if (!target) return
      void exposed()
        .editEntity(text => setDescriptionValue(text, target, undefined))
        .then(tell)
    }
  })

  const textureMenu = (id: string, name: string): MenuGroups => [
    [
      rename(id, name),
      open(() => {
        const reference = props.heading.textures()[name]
        const file = typeof reference === 'string' ? props.heading.textureFile(reference) : null
        if (file) props.openFile(file, 'image')
        else tell(`No texture file found for ${name}.`)
      }, 'Open image')
    ]
  ]

  const materialMenu = (id: string, name: string): MenuGroups => {
    const material = entity.named('materials').find(([key]) => key === name)?.[1]
    return [
      [rename(id, name), ...(material ? [copy(material)] : [])],
      [remove(() => ['materials', name])]
    ]
  }

  const renderControllerMenu = (controller: string): MenuGroups => [
    [
      open(() => void props.heading.openController(controller, 'renderController')),
      copy(controller),
      {
        id: 'duplicate',
        label: 'Duplicate',
        iconName: 'copy-plus',
        disabled: !exposed().canWriteProject(),
        onSelect: () =>
          void exposed()
            .duplicateRenderController(controller)
            .then(result => {
              if ('error' in result) return tell(result.error)
              showPart(props, 'rc', result.id)
            })
      }
    ],
    [
      remove(
        () => {
          const entry = entity.controllerEntries().find(({ id }) => id === controller)
          if (!entry) return null
          // From an entry naming several, remove only this one.
          return ['render_controllers', entry.index, ...(entry.shared ? [controller] : [])]
        },
        'Remove from entity',
        'minus-circle'
      )
    ]
  ]

  const clipMenu = (rowId: string, clip: string): MenuGroups => {
    const short = props.heading.controllerName(clip)
    const isNamed = short !== clip
    // Only once the timeline has this clip: these commands act on the selected one.
    const onClip = (run: () => void) => () =>
      void props.heading.pickClip(clip).then(picked => {
        if (picked) run()
      })
    return [
      [
        timelinePlays(props.api, clip)
          ? {
              id: 'stop',
              label: 'Stop',
              iconName: 'square',
              onSelect: () => playback().stopAnimationClip(clip)
            }
          : {
              id: 'play',
              label: 'Play',
              iconName: 'play',
              onSelect: onClip(() => playback().toggleClipPlaying(clip))
            },
        ...(isNamed ? [rename(rowId, short)] : []),
        {
          id: 'options',
          label: 'Clip options…',
          iconName: 'settings-2',
          onSelect: onClip(() => clips().openClipOptions(clip))
        },
        {
          id: 'duplicate',
          label: 'Duplicate',
          iconName: 'copy-plus',
          // The copy gets a short name in the entity, so it is listed here too.
          onSelect: onClip(() => {
            const added = clips().duplicateAnimationClip()
            if (added && entity.description())
              void exposed()
                .nameClip(added, `${isNamed ? short : clips().shortClipLabel(clip)}_copy`)
                .then(tell)
          })
        }
      ],
      [open(() => void props.heading.openClip(clip)), copy(clip)],
      [
        {
          id: 'delete',
          label: 'Delete clip',
          iconName: 'trash-2',
          danger: true,
          // The entity forgets the clip too, so no short name points at nothing.
          onSelect: onClip(() => {
            clips().deleteAnimationClip()
            if (entity.description()) void exposed().unnameClip(clip).then(tell)
          })
        }
      ]
    ]
  }

  const animationControllerMenu = (id: string, controller: string): MenuGroups => [
    [
      rename(id, props.heading.controllerName(controller)),
      open(() => void props.heading.openController(controller, 'clientAnimationController')),
      copy(controller)
    ]
  ]

  const effectMenu = (id: string, effect: string): MenuGroups => {
    const [kind, name] = splitPartId(effect)
    const track = EFFECT_TRACKS[kind as EffectKind]
    const identifier = entity.named(track).find(([key]) => key === name)?.[1]
    const sound: MenuItem[] =
      kind !== 'sound' || !identifier
        ? []
        : exposed().playingSound() === identifier
          ? [
              {
                id: 'stop',
                label: 'Stop sound',
                iconName: 'square',
                onSelect: () => exposed().stopSound()
              }
            ]
          : [
              {
                id: 'play',
                label: 'Play sound',
                iconName: 'play',
                onSelect: () => void playSound(props.preview, identifier, tell)
              }
            ]
    return [
      [...sound, rename(id, name), ...(identifier ? [copy(identifier)] : [])],
      [remove(() => [track, name])]
    ]
  }

  return ({ id }: { id: string }): MenuGroups => {
    const [kind, value] = splitPartId(id)
    // The row for a model without textures has no name, and nothing to rename or open.
    if (kind === 'texture') return value ? textureMenu(id, value) : []
    if (kind === 'material') return materialMenu(id, value)
    if (kind === 'rc') return renderControllerMenu(value)
    if (kind === 'clip') return clipMenu(id, value)
    if (kind === 'ac') return animationControllerMenu(id, value)
    if (kind === 'fx') return effectMenu(id, value)
    return []
  }
}
