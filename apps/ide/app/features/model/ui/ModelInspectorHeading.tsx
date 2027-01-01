import { EFFECT_TRACKS, blockVisuals } from '@salplabs/editor-model'
import { Show, createSignal } from 'solid-js'
import { Input, PanelIdentity, ToolbarButton } from '@salplabs/ui'
import { type ShortNameKind } from '../shortNameRename'
import { type ModelController, type ModelPreviewController } from './useModelRuntime'
import { type PartsSelection } from './partsSelection'
import { selectionHeading } from './ModelInspector'
import { blockVisualLabel } from './ModelBlockLook'

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/**
 * Show a clip in the timeline, from whichever animation file declares it.
 * Resolves false (and says why) when none does.
 */
export function createClipPicker(deps: {
  clips: () => {
    animationIds: readonly string[]
    selectAnimationFile(path: string): Promise<void>
    onAnimateClipChange(id: string): void
  }
  findFile: (id: string) => Promise<string | null>
  showMotion: () => void
  notice: (message: string) => void
}) {
  return async (id: string): Promise<boolean> => {
    deps.showMotion()
    if (!deps.clips().animationIds.includes(id)) {
      const path = await deps.findFile(id)
      if (path) await deps.clips().selectAnimationFile(path)
      if (!path || !deps.clips().animationIds.includes(id)) {
        deps.notice(`No animation file in this project declares ${id}.`)
        return false
      }
    }
    deps.clips().onAnimateClipChange(id)
    return true
  }
}

type InspectorHeadingInfo = {
  /** What the part is, such as Clip; names the panel. */
  kind: string
  icon: string
  name: string
  /** One line under the header, such as the part's full id or file. */
  description?: string
  rename?: { kind: ShortNameKind; name: string }
  open?: () => void
}

export type InspectorHeading = ReturnType<typeof createInspectorHeading>

/**
 * What the inspector is on, for the panel's own header: its kind as the
 * title, its name beside it, and the two things done to any part — rename it
 * everywhere the entity uses it, and open its file.
 */
export function createInspectorHeading(props: {
  api: ModelController
  preview: ModelPreviewController
  selection: PartsSelection
  openFile: (path: string, openerId: string) => void
}) {
  const exposed = () => props.preview.exposed
  const description = () => {
    const value = exposed().entity()?.definition?.description
    return isObject(value) ? value : null
  }
  const textures = () =>
    isObject(description()?.textures) ? (description()!.textures as Json) : {}
  const textureFile = (reference: string) =>
    props.api
      .texturePaths()
      .concat(exposed().entityTextureFiles())
      .find(path => path.replace(/\.(?:png|tga|jpe?g)$/i, '').endsWith(reference)) ?? null
  const openController = async (
    id: string,
    kind: 'renderController' | 'clientAnimationController'
  ) => {
    const file = await exposed().controllerFile(id, kind)
    if (file) props.openFile(file, 'text')
    else props.selection.tell(`No file in this project declares ${id}.`)
  }
  const pickClip = createClipPicker({
    clips: () => props.api.animationClips,
    findFile: id => exposed().controllerFile(id, 'clientAnimation'),
    showMotion: () => props.api.setStudioFocus('motion'),
    notice: message => props.selection.tell(message)
  })
  const openClip = async (id: string) => {
    const file =
      props.api.animationClips.activeAnimationPath &&
      props.api.animationClips.animationIds.includes(id)
        ? props.api.animationClips.activeAnimationPath
        : await exposed().controllerFile(id, 'clientAnimation')
    if (file) props.openFile(file, 'text')
    else props.selection.tell(`No file in this project declares ${id}.`)
  }
  const controllerName = (id: string) => {
    const animations = isObject(description()?.animations)
      ? (description()!.animations as Json)
      : {}
    return Object.entries(animations).find(([, value]) => value === id)?.[0] ?? id
  }
  const info = (): InspectorHeadingInfo | null => {
    const focus = props.api.studioFocus()
    const look = props.selection.look()
    if (focus === 'model') return selectionHeading(props.api)
    if (focus === 'effects') {
      const effect = props.selection.effect()
      const track = effect && EFFECT_TRACKS[effect.kind]
      const names = track && isObject(description()?.[track]) ? (description()![track] as Json) : {}
      if (!effect || !(effect.name in names)) return null
      return {
        kind: effect.kind === 'particle' ? 'Particle effect' : 'Sound effect',
        icon: effect.kind === 'particle' ? 'sparkles' : 'volume-2',
        name: effect.name,
        description: String(names[effect.name] || 'No identifier yet'),
        rename: { kind: effect.kind, name: effect.name }
      }
    }
    if (focus === 'scripts') {
      const owner = exposed().entityOwnerPath()
      if (!owner || !description()) return null
      return {
        kind: 'Scripts',
        icon: 'scroll-text',
        name: 'Scripts',
        description: owner.split('/').pop() ?? owner,
        open: () => props.api.openPath(owner)
      }
    }
    if (focus === 'entity') {
      const owner = exposed().entityOwnerPath()
      const identifier = description()?.identifier
      if (!owner || typeof identifier !== 'string') return null
      return {
        kind: owner.includes('/attachables/') ? 'Attachable' : 'Client entity',
        icon: 'rabbit',
        name: identifier,
        description: owner.split('/').pop() ?? owner,
        open: () => props.api.openPath(owner)
      }
    }
    if (focus === 'look' && look?.kind === 'texture') {
      const reference = String(textures()[look.name] ?? '')
      return {
        kind: 'Texture',
        icon: 'image',
        name: look.name,
        description: reference,
        rename: { kind: 'texture', name: look.name },
        open: () => {
          const file = textureFile(reference)
          if (file) props.openFile(file, 'image')
          else props.selection.tell(`No texture file found for ${look.name}.`)
        }
      }
    }
    if (focus === 'look' && look?.kind === 'material') {
      const materials = isObject(description()?.materials) ? (description()!.materials as Json) : {}
      return {
        kind: 'Material',
        icon: 'palette',
        name: look.name,
        description: String(materials[look.name] || 'No material yet'),
        rename: { kind: 'material', name: look.name }
      }
    }
    if (focus === 'look' && look?.kind === 'blockVisual') {
      const visual = blockVisuals(exposed().blockDocument()).find(entry => entry.id === look.id)
      const file = exposed().blockFile()
      if (!visual) return null
      return {
        kind: 'Block look',
        icon: 'box',
        name: blockVisualLabel(visual),
        description:
          visual.permutation !== null
            ? `Permutation ${visual.permutation + 1}`
            : visual.kind === 'placed'
              ? 'Wherever the block is placed'
              : visual.kind === 'item'
                ? 'In the inventory and in hand'
                : 'Inside another block',
        ...(file ? { open: () => props.api.openPath(file) } : {})
      }
    }
    if (focus === 'look' && look?.kind === 'renderController')
      return {
        kind: 'Render controller',
        icon: 'layers',
        name: look.id.replace(/^controller\.render\./, ''),
        description: look.id,
        open: () => void openController(look.id, 'renderController')
      }
    const clip = props.api.animationClips.selectedAnimation
    if (focus === 'motion' && clip) {
      const short = controllerName(clip)
      return {
        kind: 'Clip',
        icon: 'film',
        name: short === clip ? props.api.animationClips.shortClipLabel(clip) : short,
        description: clip,
        ...(short === clip ? {} : { rename: { kind: 'animation' as const, name: short } }),
        open: () => void openClip(clip)
      }
    }
    const controller = props.selection.controller()
    if (focus === 'behaviour' && controller)
      return {
        kind: 'Animation controller',
        icon: 'workflow',
        name: controllerName(controller),
        description: controller,
        rename: { kind: 'animation', name: controllerName(controller) },
        open: () => void openController(controller, 'clientAnimationController')
      }
    return null
  }
  const [renaming, setRenaming] = createSignal(false)
  const [draft, setDraft] = createSignal('')
  const commit = async () => {
    const target = info()?.rename
    const to = draft().trim()
    setRenaming(false)
    if (!target || !to || to === target.name) return
    const notice = await exposed().renameShortName(target.kind, target.name, to)
    props.selection.tell(notice)
    if (notice) return
    // Stay on the renamed part: what Parts picked was its old name.
    const kind = target.kind
    if (kind === 'particle' || kind === 'sound') props.selection.setEffect({ kind, name: to })
    else if (kind === 'texture' || kind === 'material') props.selection.setLook({ kind, name: to })
  }
  return {
    info,
    textureFile,
    textures,
    renaming,
    /** Rename `name`, or what the inspector is on; Parts passes the name it just picked. */
    startRename: (name = info()?.rename?.name ?? '') => {
      setDraft(name)
      setRenaming(true)
    },
    controllerName,
    openController,
    openClip,
    pickClip,
    cancelRename: () => setRenaming(false),
    draft,
    setDraft,
    commit
  }
}

const FOCUS_IDENTITY = {
  model: { icon: 'box', title: 'Model', subtitle: 'Nothing selected' },
  look: { icon: 'palette', title: 'Look', subtitle: 'Pick a texture or render controller' },
  motion: { icon: 'film', title: 'Motion', subtitle: 'Pick a clip' },
  behaviour: { icon: 'workflow', title: 'Behaviour', subtitle: 'Pick a controller' },
  entity: { icon: 'rabbit', title: 'Entity', subtitle: 'No entity shows this model' },
  scripts: { icon: 'scroll-text', title: 'Scripts', subtitle: 'No entity shows this model' },
  effects: { icon: 'sparkles', title: 'Effects', subtitle: 'Pick a particle or sound' }
} as const

/** The inspector panel's header: what it is on, or the field that renames it. */
export function InspectorHeadingTitle(props: { heading: InspectorHeading; api: ModelController }) {
  const idle = () => FOCUS_IDENTITY[props.api.studioFocus()]
  return (
    <Show
      when={props.heading.info()}
      fallback={
        <PanelIdentity icon={idle().icon} title={idle().title} subtitle={idle().subtitle} />
      }
    >
      {info => (
        <Show
          when={props.heading.renaming()}
          fallback={
            <PanelIdentity
              icon={info().icon}
              title={info().name}
              subtitle={info().description ? `${info().kind} · ${info().description}` : info().kind}
              hint={info().description}
            />
          }
        >
          <Input
            ariaLabel={`New name for ${info().name}`}
            size="sm"
            class="min-w-0 flex-1 font-mono"
            value={props.heading.draft()}
            onValueChange={props.heading.setDraft}
            // After a menu's Rename, the menu hands focus back to its row first.
            inputRef={element =>
              requestAnimationFrame(() => {
                element.focus()
                element.select()
              })
            }
            inputProps={{
              onKeyDown: event => {
                if (event.key === 'Enter') void props.heading.commit()
                if (event.key === 'Escape') props.heading.cancelRename()
              },
              onBlur: () => props.heading.cancelRename()
            }}
          />
        </Show>
      )}
    </Show>
  )
}

/** Rename and Open file, in the panel header. */
export function InspectorHeadingActions(props: {
  heading: InspectorHeading
  preview: ModelPreviewController
}) {
  return (
    <Show when={props.heading.info()}>
      {info => (
        <>
          <Show when={info().rename && props.preview.exposed.canWriteProject()}>
            <ToolbarButton
              label={`Rename ${info().name} everywhere the entity uses it`}
              tooltip="Rename"
              icon="pencil"
              size="xs"
              onClick={() => props.heading.startRename()}
            />
          </Show>
          <Show when={info().open}>
            {open => (
              <ToolbarButton
                label={`Open the file that defines ${info().name}`}
                tooltip="Open file"
                icon="external-link"
                size="xs"
                onClick={() => open()()}
              />
            )}
          </Show>
        </>
      )}
    </Show>
  )
}
