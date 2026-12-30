import type { ContributedFileOpenOptions } from '@salpland/ide-core'
import { createEffect, createMemo, createSignal, For, Match, Show, Switch } from 'solid-js'
import {
  TooltipArea,
  Badge,
  EmptyState,
  Icon,
  Input,
  InspectorSection,
  PanelIdentity,
  ToolbarButton
} from '@salpland/ui'
import type { ShortNameKind } from '../../../app/features/model/shortNameRename'
import type { ModelController, ModelPreviewController } from './useModelRuntime'
import type { PartsSelection } from './ModelParts'
import { ModelInspector, selectionHeading } from './ModelInspector'
import { ModelTexture } from './ModelTexture'
import { ModelBrush } from './ModelBrush'
import { ModelLook } from './ModelLook'
import { blockVisualLabel, ModelBlockLook } from './ModelBlockLook'
import { blockVisuals, cubeUvRects, readBlockVisual } from '@salpland/editor-model'
import { blockFaceTexture, blockMaterialsNow } from '../../../app/features/model/blockFaceTexture'
import { ModelAnimation } from './ModelAnimation'
import { ModelEntity } from './ModelEntity'
import { ModelScripts } from './ModelScripts'
import { ModelEffect } from './ModelEffect'
import { createControllerInspection } from './controllerInspection'
import { ModelMaterial } from './ModelMaterial'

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
  openFile: (path: string, openerId: string, options?: ContributedFileOpenOptions) => void
}) {
  const exposed = () => props.preview.exposed
  const description = () => {
    const value = exposed().entity()?.definition?.description
    return isObject(value) ? value : null
  }
  const textures = () =>
    isObject(description()?.textures) ? (description()!.textures as Json) : {}
  const textureFile = (reference: string) =>
    props.api.texturePaths[0]()
      .concat(exposed().entityTextureFiles())
      .find(path => path.replace(/\.(?:png|tga|jpe?g)$/i, '').endsWith(reference)) ?? null
  const openController = async (
    id: string,
    kind: 'renderController' | 'clientAnimationController',
    opener = 'text'
  ) => {
    const file = await exposed().controllerFile(id, kind)
    if (file && opener === 'flow')
      props.openFile(file, opener, { focusPart: { id, kind: 'controller' } })
    else if (file) props.openFile(file, opener)
    else props.selection.setNotice(`No file in this project declares ${id}.`)
  }
  const pickClip = createClipPicker({
    clips: () => props.api.animationClips,
    findFile: id => exposed().controllerFile(id, 'clientAnimation'),
    showMotion: () => props.api.studioFocus[1]('motion'),
    notice: message => props.selection.setNotice(message)
  })
  const openClip = async (id: string) => {
    const file =
      props.api.animationClips.activeAnimationPath &&
      props.api.animationClips.animationIds.includes(id)
        ? props.api.animationClips.activeAnimationPath
        : await exposed().controllerFile(id, 'clientAnimation')
    if (file) props.openFile(file, 'text')
    else props.selection.setNotice(`No file in this project declares ${id}.`)
  }
  const controllerName = (id: string) => {
    const animations = isObject(description()?.animations)
      ? (description()!.animations as Json)
      : {}
    return Object.entries(animations).find(([, value]) => value === id)?.[0] ?? id
  }
  const info = (): InspectorHeadingInfo | null => {
    const focus = props.api.studioFocus[0]()
    const look = props.selection.look()
    if (focus === 'model') return selectionHeading(props.api)
    if (focus === 'effects') {
      const effect = props.selection.effect()
      const track = effect && (effect.kind === 'particle' ? 'particle_effects' : 'sound_effects')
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
          else props.selection.setNotice(`No texture file found for ${look.name}.`)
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
    props.selection.setNotice(notice)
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
  const idle = () => FOCUS_IDENTITY[props.api.studioFocus[0]()]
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

/** The selected controller running now: its state and whether each way out would fire. */
function BehaviourInspector(props: { preview: ModelPreviewController; controller: string }) {
  const live = createControllerInspection(
    () => props.preview.exposed,
    () => props.controller
  )
  return (
    <Show
      when={live().state}
      fallback={
        <EmptyState
          variant="sidebar"
          icon="play"
          title="Not running"
          description="Press Play on the viewport to watch this controller pick its states."
        />
      }
    >
      {name => (
        <InspectorSection
          label="Now in"
          meta={name()}
          icon="circle-dot"
          density="dense"
          collapsible
        >
          <ul aria-label="Ways out" class="m-0 flex list-none flex-col gap-1 p-0">
            <For
              each={live().transitions}
              keyed={false}
              fallback={
                <li class="text-2xs text-[var(--salp-text-muted)]">No way out of this state.</li>
              }
            >
              {transition => (
                <li class="flex min-w-0 items-center gap-1.5 text-2xs">
                  <Icon
                    name="arrow-right"
                    size="xs"
                    class="shrink-0 text-[var(--salp-text-muted)]"
                  />
                  <span class="w-20 shrink-0 truncate font-mono">{transition().target}</span>
                  <TooltipArea
                    class="min-w-0 flex-1 truncate text-3xs text-[var(--salp-text-dimmed)]"
                    content={transition().condition}
                  >
                    <code>{transition().condition}</code>
                  </TooltipArea>
                  <Badge
                    size="xs"
                    variant="soft"
                    tone={
                      transition().value === null
                        ? 'danger'
                        : transition().value
                          ? 'success'
                          : 'default'
                    }
                    label={
                      transition().value === null ? 'error' : transition().value ? 'fires' : 'waits'
                    }
                  />
                </li>
              )}
            </For>
          </ul>
        </InspectorSection>
      )}
    </Show>
  )
}

/**
 * One inspector that follows what Parts has the artist on: a bone or cube's
 * properties, a texture's UVs and brush, a render controller's rules, a
 * clip's settings, or a controller's live state. The panel header names it.
 */
export function ModelStudioInspector(props: {
  api: ModelController
  preview: ModelPreviewController
  selection: PartsSelection
  heading: InspectorHeading
}) {
  const focus = () => props.api.studioFocus[0]()
  const look = () => props.selection.look()
  /** The material instances a block's faces can name, across all its visuals; null for an entity. */
  const blockMaterials = () => {
    const document = props.preview.exposed.blockDocument()
    if (!document) return null
    const names = blockVisuals(document).flatMap(visual =>
      readBlockVisual(visual, document).materials.map(instance => instance.key)
    )
    return [...new Set(names)].filter(name => name !== '*').sort()
  }

  // Picking a texture in Parts makes it the one the UV map and brush work on.
  createEffect(
    () => {
      const item = look()
      if (focus() !== 'look' || item?.kind !== 'texture') return null
      const reference = props.heading.textures()[item.name]
      return typeof reference === 'string' ? props.heading.textureFile(reference) : null
    },
    path => {
      if (path && path !== props.api.texturePath[0]()) props.api.texturePath[1](path)
    }
  )

  // A block face draws its material instance's texture: the UV map shows that one.
  createEffect(
    () => {
      const exposed = props.preview.exposed
      const document = exposed.blockDocument()
      const cube = props.api.currentCube()
      const bone = props.api.currentBone()
      if (!document || !cube || !bone || focus() !== 'look') return null
      const face = props.api.selectedFace[0]()
      const materials = blockMaterialsNow(document, exposed.blockVisual(), condition =>
        exposed.evaluateBlock(condition)
      )
      const name = blockFaceTexture(
        materials,
        face,
        cubeUvRects(cube, bone)[face]?.material ?? null
      )
      return name ? exposed.terrainTextureFile(name) : null
    },
    path => {
      if (!path || path === props.api.texturePath[0]()) return
      // A material can name a texture the block did not use when it was opened.
      const known = props.api.texturePaths[0]()
      if (!known.includes(path)) props.api.texturePaths[1]([...known, path])
      props.api.texturePath[1](path)
    }
  )

  /** What is picked, by name: another pick starts its panel fresh, an edit of it does not. */
  const picked = createMemo(() => {
    const at = focus()
    const item = at === 'look' ? look() : at === 'effects' ? props.selection.effect() : null
    const name = item ? `${item.kind}:${'id' in item ? item.id : item.name}` : ''
    return `${at}:${at === 'behaviour' ? (props.selection.controller() ?? '') : name}`
  })

  return (
    <div aria-label="Inspector" class="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto">
      <Show when={picked()} keyed>
        {_ => (
          <Switch>
            <Match when={focus() === 'model'}>
              <Show
                when={props.api.currentBone()}
                fallback={
                  <EmptyState
                    variant="sidebar"
                    icon="mouse-pointer-click"
                    title="Nothing selected"
                    description="Click a part of the model, or pick a bone in Parts, to edit it."
                  />
                }
              >
                <ModelInspector api={props.api} />
              </Show>
            </Match>
            <Match when={focus() === 'look'}>
              <Show
                when={look()?.kind !== 'material'}
                fallback={
                  <ModelMaterial
                    preview={props.preview}
                    selection={props.selection}
                    name={(look() as { name: string }).name}
                  />
                }
              >
                <Show
                  when={look()?.kind !== 'blockVisual'}
                  fallback={
                    <ModelBlockLook preview={props.preview} id={(look() as { id: string }).id} />
                  }
                >
                  <Show
                    when={
                      look()?.kind === 'renderController' ? (look() as { id: string }).id : null
                    }
                    fallback={
                      <>
                        <ModelTexture
                          api={props.api}
                          materials={blockMaterials}
                          editTexture={(path, change, texelWidth) =>
                            props.preview.exposed.editTexture(path, change, texelWidth)
                          }
                          createTexture={
                            props.preview.exposed.canWriteProject()
                              ? bytes => props.preview.exposed.createTexture(bytes)
                              : undefined
                          }
                        />
                        <ModelBrush preview={props.preview} />
                      </>
                    }
                  >
                    {id => (
                      <ModelLook
                        preview={props.preview}
                        only={id()}
                        onDuplicated={copy =>
                          props.selection.setLook({ kind: 'renderController', id: copy })
                        }
                      />
                    )}
                  </Show>
                </Show>
              </Show>
            </Match>
            <Match when={focus() === 'motion'}>
              <ModelAnimation api={props.api} />
            </Match>
            <Match when={focus() === 'entity'}>
              <Show
                when={props.preview.exposed.entity()?.definition}
                fallback={
                  <EmptyState
                    variant="sidebar"
                    icon="rabbit"
                    title="No entity"
                    description="No client entity or attachable shows this model."
                  />
                }
              >
                <ModelEntity preview={props.preview} selection={props.selection} />
              </Show>
            </Match>
            <Match when={focus() === 'effects'}>
              <Show
                when={props.heading.info() && props.selection.effect()}
                fallback={
                  <EmptyState
                    variant="sidebar"
                    icon="sparkles"
                    title="No effect picked"
                    description="Pick a particle or sound in Parts under Effects, or add one."
                  />
                }
              >
                {effect => (
                  <ModelEffect
                    preview={props.preview}
                    selection={props.selection}
                    effect={effect()}
                    pickClip={props.heading.pickClip}
                    pickController={id => {
                      props.selection.setController(id)
                      props.api.studioFocus[1]('behaviour')
                    }}
                    openFile={path => props.api.openPath(path)}
                    openParticle={(path, testEntity) =>
                      props.api.openFile(path, 'particle-edit', { testEntity })
                    }
                  />
                )}
              </Show>
            </Match>
            <Match when={focus() === 'scripts'}>
              <Show
                when={props.preview.exposed.entity()?.definition}
                fallback={
                  <EmptyState
                    variant="sidebar"
                    icon="scroll-text"
                    title="No entity"
                    description="No client entity or attachable shows this model."
                  />
                }
              >
                <ModelScripts preview={props.preview} selection={props.selection} />
              </Show>
            </Match>
            <Match when={focus() === 'behaviour'}>
              <Show
                when={props.selection.controller()}
                fallback={
                  <EmptyState
                    variant="sidebar"
                    icon="workflow"
                    title="No controller picked"
                    description="Pick one in Parts under Behaviour."
                  />
                }
              >
                {id => <BehaviourInspector preview={props.preview} controller={id()} />}
              </Show>
            </Match>
          </Switch>
        )}
      </Show>
    </div>
  )
}
