import { createMemo, createSignal, Show } from 'solid-js'
import {
  Alert,
  Badge,
  Icon,
  Menu,
  OutlineNav,
  OutlineSection,
  PanelIdentity,
  ToolbarButton,
  type MenuItem,
  type OutlineNavAction,
  type OutlineNavGroup
} from '@salpland/ui'
import type { StudioFocus } from '../../../app/features/model/modelPanels'
import type { EffectKind } from '../../../app/features/model/shortNameRename'
import type { ModelController, ModelPreviewController } from './useModelRuntime'
import type { InspectorHeading } from './ModelStudioInspector'
import { ModelOutliner } from './ModelOutliner'
import {
  ModelEntitySetupCard,
  ModelLinkPartCard,
  PART_LABELS,
  type SetupCardState
} from './ModelSetup'
import type { EffectTrack } from '../../../app/features/shared/effectFirings'
import type { NewPartKind } from '../../../app/features/model/modelSetup'
import { blockVisualLabel } from './ModelBlockLook'
import { sameDocumentPath } from '../../../app/workbench/editor/documentIdentity'
import { blockVisuals, moveBlockPermutation, type BlockVisual } from '@salpland/editor-model'
import {
  moveDescriptionItem,
  setDescriptionValue
} from '../../../app/features/model/entityDescriptionEdits'

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json =>
  !!value && typeof value === 'object' && !Array.isArray(value)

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
  /** A message for the artist, such as why a rename or template did not fit. */
  notice: () => string | null
  setNotice: (message: string | null) => void
}

const fileName = (path: string) => path.split('/').pop() ?? path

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
const revealInspector = (api: ModelController) => api.modelPanelLayout.setOpen('inspector', true)

/**
 * Everything the model is made of, in one list: its shape (bones and cubes),
 * its look (textures and render rules), its motion (clips) and its
 * behaviour (controllers). Picking an item points the inspector and the dock
 * at it; what can be done to it is in the inspector's heading.
 */
export function ModelParts(props: {
  api: ModelController
  preview: ModelPreviewController
  selection: PartsSelection
  heading: InspectorHeading
  openFile: (path: string, openerId: string) => void
  /** The setup or link card Parts shows above the model, if any. */
  setup?: SetupCardState
}) {
  const exposed = () => props.preview.exposed
  const focus = () => props.api.studioFocus[0]()
  const setFocus = (next: StudioFocus) => props.api.studioFocus[1](next)
  const clips = () => props.api.animationClips
  const parts = createPartActions(props)
  const playback = () => props.api.animationPlayback
  /** Whether the timeline plays the clip (not paused) or Play's entity runs it. */
  const timelinePlays = (id: string) =>
    playback().isClipMarkedPlaying(id) && !playback().isClipPaused(id)
  const playPlays = (id: string) => exposed().activeClips().includes(id)
  const timelinePlaying = () => playback().playingAnimationIds.filter(timelinePlays)
  /** A header's add button, or a menu of what it can add. */
  const add = (label: string, run: () => void): OutlineNavAction => ({
    label,
    tooltip: 'Add',
    onSelect: run
  })
  const addMenu = (label: string, items: readonly MenuItem[]): OutlineNavAction => ({
    label,
    tooltip: 'Add',
    menu: [items]
  })

  const description = createMemo(() => {
    const value = exposed().entity()?.definition?.description
    return isObject(value) ? value : null
  })
  const named = (key: string): [string, string][] => {
    const value = description()?.[key]
    return isObject(value)
      ? Object.entries(value).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string'
        )
      : []
  }
  const rawControllers = () =>
    Array.isArray(description()?.render_controllers)
      ? (description()!.render_controllers as unknown[])
      : []
  // Each controller with its entry's place in the list; one entry may name several.
  const controllerEntries = () =>
    rawControllers().flatMap((entry, index) =>
      typeof entry === 'string'
        ? [{ id: entry, index, shared: false }]
        : isObject(entry)
          ? Object.keys(entry).map(id => ({ id, index, shared: Object.keys(entry).length > 1 }))
          : []
    )
  const renderControllers = () => controllerEntries().map(entry => entry.id)
  // Rows move entries only while each row is one whole entry of the list.
  const orderable = () =>
    controllerEntries().length === rawControllers().length &&
    controllerEntries().every(entry => !entry.shared)
  const controllers = () => named('animations').filter(([, id]) => id.startsWith('controller.'))
  // The clips the entity names, by the short names its scripts and controllers use.
  const namedClips = () => named('animations').filter(([, id]) => !id.startsWith('controller.'))
  const pickClip = (id: string) => props.heading.pickClip(id)

  // A geometry nothing shows offers its entity setup until the artist closes it.
  const [entityDismissed, setEntityDismissed] = createSignal(false)
  const offersEntity = () =>
    !description() &&
    !exposed().blockDocument() &&
    !exposed().geometryBlock() &&
    exposed().entityResolved() &&
    exposed().canWriteProject() &&
    !!props.api.activeGeometry()
  const setupCard = () =>
    props.setup?.card() ?? (offersEntity() && !entityDismissed() ? 'entity' : null)
  /** Point Parts at a part the entity just gained. */
  const showLinked = (kind: NewPartKind, id: string) => {
    if (kind === 'renderController') {
      props.selection.setLook({ kind: 'renderController', id })
      setFocus('look')
    } else if (kind === 'animationController') {
      props.selection.setController(id)
      setFocus('behaviour')
    } else void pickClip(id)
  }

  // Outline ids carry their kind: `texture:default`, `rc:controller.render.pig`, …
  const current = (): string | null => {
    if (focus() === 'look') {
      const look = props.selection.look()
      return look
        ? look.kind === 'renderController'
          ? `rc:${look.id}`
          : look.kind === 'blockVisual'
            ? `bv:${look.id}`
            : `${look.kind}:${look.name}`
        : description()
          ? null
          : 'texture:'
    }
    if (focus() === 'motion')
      return clips().selectedAnimation ? `clip:${clips().selectedAnimation}` : null
    if (focus() === 'behaviour')
      return props.selection.controller() ? `ac:${props.selection.controller()}` : null
    if (focus() === 'scripts') return 'scripts'
    if (focus() === 'effects') {
      const effect = props.selection.effect()
      return effect ? `fx:${effect.kind}:${effect.name}` : null
    }
    return null
  }
  const select = (id: string) => {
    revealInspector(props.api)
    const [kind, ...rest] = id.split(':')
    const value = rest.join(':')
    if (kind === 'texture') {
      props.selection.setLook(value ? { kind: 'texture', name: value } : null)
      setFocus('look')
    } else if (kind === 'material') {
      props.selection.setLook({ kind: 'material', name: value })
      setFocus('look')
    } else if (kind === 'rc') {
      props.selection.setLook({ kind: 'renderController', id: value })
      setFocus('look')
    } else if (kind === 'bv') {
      props.selection.setLook({ kind: 'blockVisual', id: value })
      setFocus('look')
      // The stage draws the look picked: placed, as an item or embedded.
      const visual = visuals().find(entry => entry.id === value)
      if (visual) void exposed().setBlockVisual(visual.kind)
    } else if (kind === 'clip') {
      void pickClip(value)
    } else if (kind === 'ac') {
      props.selection.setController(value)
      setFocus('behaviour')
    } else if (kind === 'scripts') {
      setFocus('scripts')
    } else if (kind === 'fx') {
      const [effect, ...name] = value.split(':')
      props.selection.setEffect({ kind: effect as EffectKind, name: name.join(':') })
      setFocus('effects')
    }
  }

  const lookGroups = createMemo<OutlineNavGroup[]>(() => {
    const declared = description()
      ? named('textures').map(([name, path]) => ({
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
    const materials = named('materials').map(([name, material]) => ({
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
      items: renderControllers().map(id => ({
        id: `rc:${id}`,
        label: id.replace(/^controller\.render\./, ''),
        icon: 'layers',
        iconTone: 'muted' as const,
        description: id
      }))
    }
  ])
  // A block's looks: placed (its own, then permutations, a later one winning), item, embedded.
  const visuals = createMemo(() => {
    const document = exposed().blockDocument()
    return document ? blockVisuals(document) : []
  })
  const visualItem = (visual: BlockVisual) => ({
    id: `bv:${visual.id}`,
    label: blockVisualLabel(visual),
    icon: visual.kind === 'item' ? 'package' : visual.kind === 'embedded' ? 'flower' : 'box',
    iconTone: 'muted' as const,
    description: !visual.declared
      ? 'Same as placed'
      : visual.permutation === null
        ? undefined
        : `Permutation ${visual.permutation + 1}`
  })
  const placedVisuals = () => visuals().filter(visual => visual.kind === 'placed')
  const visualOrder = createMemo<OutlineNavGroup[]>(() => [
    { id: 'block-visuals', items: placedVisuals().map(visualItem) }
  ])
  const otherVisuals = createMemo<OutlineNavGroup[]>(() => [
    {
      id: 'block-other-visuals',
      items: visuals()
        .filter(visual => visual.kind !== 'placed' && visual.permutation === null)
        .map(visualItem)
    }
  ])
  /** Moving a permutation's look moves the permutation; the block's own stays first. */
  const reorderVisuals = (moved: { from: number; to: number }) => {
    const from = placedVisuals()[moved.from]?.permutation
    const to = placedVisuals()[moved.to]?.permutation
    if (from === null || from === undefined || to === null || to === undefined) {
      props.selection.setNotice("The block's own look stays first.")
      return false
    }
    void exposed()
      .editBlock(text => moveBlockPermutation(text, from, to))
      .then(props.selection.setNotice)
  }
  const reorderControllers = (moved: { from: number; to: number }) =>
    void exposed()
      .editEntity(text => moveDescriptionItem(text, ['render_controllers'], moved.from, moved.to))
      .then(props.selection.setNotice)

  const groups = createMemo<OutlineNavGroup[]>(() => {
    const clipItem = (id: string, label: string) => {
      const timeline = timelinePlays(id)
      const play = playPlays(id)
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
    const motion = description()
      ? namedClips().map(([name, id]) => clipItem(id, name))
      : clips().animationIds.map((id: string) => clipItem(id, clips().shortClipLabel(id)))
    const scriptsRow = {
      id: 'scripts',
      label: 'Scripts',
      icon: 'scroll-text',
      iconTone: 'muted' as const,
      description: 'What the entity plays and the Molang it runs'
    }
    const behaviour = controllers().map(([name, id]) => ({
      id: `ac:${id}`,
      label: name,
      icon: 'workflow',
      iconTone: 'muted' as const,
      count: exposed().controllerStates()[id],
      countTone: 'primary' as const,
      description: id
    }))
    const effects = (kind: EffectKind) =>
      named(EFFECT_TRACKS[kind]).map(([name, id]) => ({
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
      ...(description()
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

  const copy = (text: string): MenuItem => ({
    id: 'copy',
    label: 'Copy identifier',
    iconName: 'copy',
    onSelect: () => void navigator.clipboard?.writeText(text)
  })
  const rename = (name: string, pick: () => void): MenuItem => ({
    id: 'rename',
    label: 'Rename',
    iconName: 'pencil',
    disabled: !exposed().canWriteProject(),
    onSelect: () => {
      pick()
      props.heading.startRename(name)
    }
  })
  const itemMenu = (item: { id: string }): (readonly MenuItem[])[] => {
    const [kind, ...rest] = item.id.split(':')
    const value = rest.join(':')
    const pick = () => select(item.id)
    if (kind === 'texture' && value)
      return [
        [
          rename(value, pick),
          {
            id: 'open',
            label: 'Open image',
            iconName: 'external-link',
            onSelect: () => {
              const reference = props.heading.textures()[value]
              const file =
                typeof reference === 'string' ? props.heading.textureFile(reference) : null
              if (file) props.openFile(file, 'image')
              else props.selection.setNotice(`No texture file found for ${value}.`)
            }
          }
        ]
      ]
    if (kind === 'material') {
      const material = named('materials').find(([name]) => name === value)?.[1] ?? ''
      return [
        [rename(value, pick), ...(material ? [copy(material)] : [])],
        [
          {
            id: 'remove',
            label: 'Remove',
            iconName: 'trash-2',
            danger: true,
            disabled: !exposed().canWriteProject(),
            onSelect: () =>
              void exposed()
                .editEntity(text => setDescriptionValue(text, ['materials', value], undefined))
                .then(props.selection.setNotice)
          }
        ]
      ]
    }
    if (kind === 'rc')
      return [
        [
          {
            id: 'open',
            label: 'Open file',
            iconName: 'external-link',
            onSelect: () => void props.heading.openController(value, 'renderController')
          },
          copy(value),
          {
            id: 'duplicate',
            label: 'Duplicate',
            iconName: 'copy-plus',
            disabled: !exposed().canWriteProject(),
            onSelect: () =>
              void exposed()
                .duplicateRenderController(value)
                .then(result => {
                  if ('error' in result) return props.selection.setNotice(result.error)
                  props.selection.setNotice(null)
                  props.selection.setLook({ kind: 'renderController', id: result.id })
                  setFocus('look')
                })
          }
        ],
        [
          {
            id: 'remove',
            label: 'Remove from entity',
            iconName: 'minus-circle',
            danger: true,
            disabled: !exposed().canWriteProject(),
            onSelect: () => {
              const entry = controllerEntries().find(candidate => candidate.id === value)
              if (!entry) return
              // From an entry naming several, remove only this one.
              const path = entry.shared
                ? ['render_controllers', entry.index, value]
                : ['render_controllers', entry.index]
              void exposed()
                .editEntity(text => setDescriptionValue(text, path, undefined))
                .then(props.selection.setNotice)
            }
          }
        ]
      ]
    if (kind === 'clip') {
      const short = props.heading.controllerName(value)
      const playing = timelinePlays(value)
      // Only once the timeline has this clip: these commands act on the selected one.
      const onClip = (run: () => void) => () =>
        void pickClip(value).then(picked => {
          if (picked) run()
        })
      return [
        [
          playing
            ? {
                id: 'stop',
                label: 'Stop',
                iconName: 'square',
                onSelect: () => playback().stopAnimationClip(value)
              }
            : {
                id: 'play',
                label: 'Play',
                iconName: 'play',
                onSelect: onClip(() => playback().toggleClipPlaying(value))
              },
          ...(short !== value ? [rename(short, pick)] : []),
          {
            id: 'options',
            label: 'Clip options…',
            iconName: 'settings-2',
            onSelect: onClip(() => clips().openClipOptions(value))
          },
          {
            id: 'duplicate',
            label: 'Duplicate',
            iconName: 'copy-plus',
            // The copy gets a short name in the entity, so it is listed here too.
            onSelect: onClip(() => {
              const copy = clips().duplicateAnimationClip()
              if (copy && description())
                void exposed()
                  .nameClip(copy, `${short === value ? clips().shortClipLabel(value) : short}_copy`)
                  .then(props.selection.setNotice)
            })
          }
        ],
        [
          {
            id: 'open',
            label: 'Open file',
            iconName: 'external-link',
            onSelect: () => void props.heading.openClip(value)
          },
          copy(value)
        ],
        [
          {
            id: 'delete',
            label: 'Delete clip',
            iconName: 'trash-2',
            danger: true,
            // The entity forgets the clip too, so no short name points at nothing.
            onSelect: onClip(() => {
              clips().deleteAnimationClip()
              if (description()) void exposed().unnameClip(value).then(props.selection.setNotice)
            })
          }
        ]
      ]
    }
    if (kind === 'fx') {
      const [effect, ...rest] = value.split(':')
      const name = rest.join(':')
      const track = EFFECT_TRACKS[effect as EffectKind]
      const identifier = named(track).find(([key]) => key === name)?.[1] ?? ''
      return [
        [
          ...(effect === 'sound' && identifier
            ? [
                exposed().playingSound() === identifier
                  ? {
                      id: 'stop',
                      label: 'Stop sound',
                      iconName: 'square',
                      onSelect: () => exposed().stopSound()
                    }
                  : {
                      id: 'play',
                      label: 'Play sound',
                      iconName: 'play',
                      onSelect: () =>
                        void playSound(props.preview, identifier, props.selection.setNotice)
                    }
              ]
            : []),
          rename(name, pick),
          ...(identifier ? [copy(identifier)] : [])
        ],
        [
          {
            id: 'remove',
            label: 'Remove',
            iconName: 'trash-2',
            danger: true,
            disabled: !exposed().canWriteProject(),
            onSelect: () =>
              void exposed()
                .editEntity(text => setDescriptionValue(text, [track, name], undefined))
                .then(props.selection.setNotice)
          }
        ]
      ]
    }
    if (kind === 'ac')
      return [
        [
          rename(props.heading.controllerName(value), pick),
          {
            id: 'flow',
            label: 'Open in Flow',
            iconName: 'git-branch',
            onSelect: () =>
              void props.heading.openController(value, 'clientAnimationController', 'flow')
          },
          {
            id: 'open',
            label: 'Open file',
            iconName: 'external-link',
            onSelect: () => void props.heading.openController(value, 'clientAnimationController')
          },
          copy(value)
        ]
      ]
    return []
  }

  return (
    <aside aria-label="Parts" class="flex min-h-0 min-w-0 flex-1 flex-col">
      <Show when={props.selection.notice()}>
        {message => (
          <div class="shrink-0 border-b border-[var(--salp-divider-color)] p-2">
            <Alert
              tone="warning"
              variant="soft"
              description={message()}
              closeLabel="Dismiss"
              onClose={() => props.selection.setNotice(null)}
            />
          </div>
        )}
      </Show>
      <div class="min-h-0 flex-1 overflow-y-auto">
        <Show when={setupCard()}>
          {card => (
            <div class="border-b border-[var(--salp-divider-color)] p-1.5">
              <Show
                when={card() === 'entity' ? null : (card() as { link: NewPartKind }).link}
                fallback={
                  <ModelEntitySetupCard
                    api={props.api}
                    preview={props.preview}
                    onClose={() => {
                      setEntityDismissed(true)
                      props.setup?.setCard(null)
                    }}
                    onNotice={props.selection.setNotice}
                    onOpenOwner={path => props.openFile(path, 'model-edit')}
                  />
                }
              >
                {kind => (
                  <ModelLinkPartCard
                    preview={props.preview}
                    kind={kind()}
                    onClose={() => props.setup?.setCard(null)}
                    onLinked={id => {
                      props.setup?.setCard(null)
                      showLinked(kind(), id)
                    }}
                  />
                )}
              </Show>
            </div>
          )}
        </Show>
        <div
          class="flex min-w-0 flex-col"
          onPointerDown={event => {
            if (focus() !== 'motion') setFocus('model')
            if ((event.target as Element).closest('[data-outliner-key]')) revealInspector(props.api)
          }}
        >
          <ModelOutliner api={props.api} />
        </div>
        <div class="space-y-3 border-t border-[var(--salp-divider-color)] p-1.5">
          <Show when={lookGroups().length}>
            <OutlineNav
              ariaLabel="Look"
              groups={lookGroups()}
              value={current()}
              onValueChange={select}
              itemMenu={itemMenu}
            />
          </Show>
          <Show when={visuals().length}>
            <section aria-label="Block visuals" class="space-y-px">
              <p class="flex items-baseline gap-1.5 px-2 pb-1 text-2xs font-semibold text-[var(--salp-text-muted)]">
                Visuals
              </p>
              <OutlineNav
                ariaLabel="Block visuals in the order they apply"
                groups={visualOrder()}
                value={current()}
                onValueChange={select}
                onReorder={reorderVisuals}
                reorderLocked={!exposed().blockFile() || placedVisuals().length < 3}
              />
              <OutlineNav
                ariaLabel="Item and embedded looks"
                groups={otherVisuals()}
                value={current()}
                onValueChange={select}
              />
            </section>
          </Show>
          <Show when={renderControllers().length || parts.canEdit()}>
            <OutlineSection
              label="Render controllers"
              action={
                parts.canEdit()
                  ? addMenu('Add render controller', parts.partItems('renderController'))
                  : undefined
              }
            >
              <OutlineNav
                ariaLabel="Render controllers in draw order"
                groups={drawOrder()}
                value={current()}
                onValueChange={select}
                onReorder={reorderControllers}
                reorderLocked={!exposed().canWriteProject() || !orderable()}
                itemMenu={itemMenu}
              />
            </OutlineSection>
          </Show>
          <Show when={timelinePlaying().length || exposed().activeClips().length}>
            <div class="flex min-w-0 items-center gap-1.5 rounded-md bg-[var(--salp-accent)]/8 px-2 py-1 text-2xs text-[var(--salp-text-muted)]">
              <Icon name="play" size="xs" class="shrink-0 text-[var(--salp-accent)]" />
              <span class="min-w-0 flex-1 truncate">
                {timelinePlaying().length
                  ? `${timelinePlaying().length} playing in the timeline`
                  : `${exposed().activeClips().length} running in Play — stop it in the Play bar`}
              </span>
              <Show when={timelinePlaying().length}>
                <ToolbarButton
                  label="Stop every clip the timeline plays"
                  tooltip="Stop all"
                  icon="square"
                  size="xs"
                  onClick={() => playback().stopAnimationClip(...timelinePlaying())}
                />
              </Show>
            </div>
          </Show>
          <OutlineNav
            ariaLabel="Motion and behaviour"
            groups={groups()}
            value={current()}
            onValueChange={select}
            itemMenu={itemMenu}
          />
        </div>
      </div>
    </aside>
  )
}

const entityDescription = (preview: ModelPreviewController) => {
  const value = preview.exposed.entity()?.definition?.description
  return isObject(value) ? value : null
}

/** The Parts panel's header: the entity (or bare geometry) and its file. */
export function ModelPartsTitle(props: { api: ModelController; preview: ModelPreviewController }) {
  const exposed = () => props.preview.exposed
  const description = () => entityDescription(props.preview)
  // A block names itself; its file is the one the studio opened.
  const block = () => {
    const root = exposed().blockDocument()
    const owner = isObject(root) ? root['minecraft:block'] : null
    const identifier =
      isObject(owner) && isObject(owner.description) ? owner.description.identifier : null
    return typeof identifier === 'string' ? identifier : null
  }
  const title = () =>
    typeof description()?.identifier === 'string'
      ? (description()!.identifier as string)
      : (block() ??
        exposed().geometryBlock()?.identifier ??
        props.api.activeGeometry()?.description.identifier ??
        'Model')

  const owner = () =>
    exposed().entityOwnerPath() ??
    (block() ? exposed().blockFile() : (exposed().geometryBlock()?.path ?? null))
  const subtitle = () =>
    owner() ? fileName(owner()!) : block() ? 'Vanilla block' : 'Geometry only — nothing shows it'
  const identity = () => (
    <PanelIdentity
      icon={description() ? 'rabbit' : 'box'}
      title={title()}
      mono
      subtitle={subtitle()}
      hint={owner() ?? undefined}
      status={
        <Show when={props.api.exposed.hasPendingEdits()}>
          <Badge shape="dot" tone="warning" aria-label="Unsaved changes" />
        </Show>
      }
    />
  )
  // The entity's own settings open from its name.
  return (
    <Show when={description()} fallback={identity()}>
      <button
        type="button"
        aria-label={`Entity settings of ${title()}`}
        aria-pressed={props.api.studioFocus[0]() === 'entity' ? 'true' : 'false'}
        class="-my-1 -ms-1 flex min-w-0 flex-1 cursor-pointer rounded-md p-1 text-start outline-none hover:bg-[var(--salp-state-hover)] focus-visible:bg-[var(--salp-state-focus)] aria-[pressed=true]:bg-[var(--salp-state-selected)]"
        onClick={() => {
          revealInspector(props.api)
          props.api.studioFocus[1]('entity')
        }}
      >
        {identity()}
      </button>
    </Show>
  )
}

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
  const setFocus = (next: StudioFocus) => props.api.studioFocus[1](next)
  const clips = () => props.api.animationClips
  const description = () => entityDescription(props.preview)
  const notify = (message: string | null) => props.selection.setNotice(message)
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
    setFocus('motion')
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
      props.selection.setLook({ kind: 'renderController', id: result.id })
      setFocus('look')
    } else if (kind === 'animationController') {
      props.selection.setController(result.id)
      setFocus('behaviour')
    } else {
      setFocus('motion')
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
        props.selection.setLook({ kind: 'material', name })
        setFocus('look')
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
        props.selection.setEffect({ kind, name })
        setFocus('effects')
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

/** Add a bone, cube, locator, clip or a ready-made controller. */
export function ModelPartsAdd(props: {
  api: ModelController
  preview: ModelPreviewController
  selection: PartsSelection
  setup?: SetupCardState
}) {
  const exposed = () => props.preview.exposed
  const setFocus = (next: StudioFocus) => props.api.studioFocus[1](next)
  const description = () => entityDescription(props.preview)
  const parts = createPartActions(props)
  const [adding, setAdding] = createSignal(false)
  const partMenu = (kind: NewPartKind, label: string, iconName: string): MenuItem => ({
    id: `part-${kind}`,
    label,
    iconName,
    children: [parts.partItems(kind)]
  })
  const addItems = (): (readonly MenuItem[])[] => [
    [
      {
        id: 'bone',
        label: 'Bone',
        iconName: 'bone',
        onSelect: () => {
          setFocus('model')
          props.api.outlinerModel().actions.addBone(false)
        }
      },
      {
        id: 'cube',
        label: 'Cube',
        iconName: 'box',
        disabled: !props.api.currentBone(),
        description: props.api.currentBone() ? undefined : 'Pick a bone first',
        onSelect: () => {
          setFocus('model')
          props.api.outlinerModel().actions.addCube()
        }
      },
      {
        id: 'locator',
        label: 'Locator',
        iconName: 'crosshair',
        disabled: !props.api.currentBone(),
        onSelect: () => {
          setFocus('model')
          props.api.outlinerModel().actions.addLocator()
        }
      }
    ],
    [
      ...(!description() && !exposed().blockDocument() && exposed().canWriteProject()
        ? [
            {
              id: 'entity',
              label: 'Entity, attachable or block…',
              iconName: 'rabbit',
              onSelect: () => props.setup?.setCard('entity')
            }
          ]
        : []),
      ...parts.clipItems()
    ],
    ...(parts.canEdit()
      ? [
          [
            {
              id: 'material',
              label: 'Material',
              iconName: 'palette',
              onSelect: parts.addMaterial
            },
            ...(['particle', 'sound'] as const).map(kind => ({
              id: kind,
              label: kind === 'particle' ? 'Particle effect' : 'Sound effect',
              iconName: kind === 'particle' ? 'sparkles' : 'volume-2',
              onSelect: () => parts.addEffect(kind)
            }))
          ],
          [
            partMenu('animation', 'Animation', 'film'),
            partMenu('animationController', 'Animation controller', 'workflow'),
            partMenu('renderController', 'Render controller', 'layers')
          ]
        ]
      : [])
  ]

  return (
    <Menu
      ariaLabel="Add to the model"
      open={adding()}
      onOpenChange={setAdding}
      groups={addItems()}
      renderTrigger={attributes => (
        <ToolbarButton
          {...attributes}
          label="Add to the model"
          tooltip="Add"
          icon="plus"
          size="xs"
        />
      )}
    />
  )
}

/** Open the entity's file in the editor picked for client entities. */
export function ModelPartsOpen(props: { api: ModelController; preview: ModelPreviewController }) {
  return (
    <Show when={props.preview.exposed.entityOwnerPath()}>
      {path => (
        <ToolbarButton
          label={`Open ${fileName(path())}`}
          tooltip="Open file"
          icon="external-link"
          size="xs"
          onClick={() => props.api.openPath(path())}
        />
      )}
    </Show>
  )
}
