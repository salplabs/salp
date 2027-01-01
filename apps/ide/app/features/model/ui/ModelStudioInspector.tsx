import { type InspectorHeading } from './ModelInspectorHeading'
import { For, Match, Show, Switch, createEffect, createMemo } from 'solid-js'
import { Badge, Empty, Icon, InspectorSection, TooltipArea } from '@salplabs/ui'
import { type ModelController, type ModelPreviewController } from './useModelRuntime'
import { type PartsSelection } from './partsSelection'
import { ModelInspector } from './ModelInspector'
import { ModelTexture } from './ModelTexture'
import { ModelBrush } from './ModelBrush'
import { ModelLook } from './ModelLook'
import { ModelBlockLook } from './ModelBlockLook'
import { blockVisuals, cubeUvRects, readBlockVisual } from '@salplabs/editor-model'
import { activeBlockMaterials, blockFaceTexture } from '../blockFaceTexture'
import { ModelAnimation } from './ModelAnimation'
import { ModelEntity } from './ModelEntity'
import { ModelScripts } from './ModelScripts'
import { ModelEffect } from './ModelEffect'
import { createControllerInspection } from './controllerInspection'
import { ModelMaterial } from './ModelMaterial'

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
        <Empty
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
  const focus = () => props.api.studioFocus()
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
      if (path) props.api.setTexturePath(path)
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
      const face = props.api.selectedFace()
      const materials = activeBlockMaterials(document, exposed.blockVisual(), condition =>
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
      if (!path) return
      // A material can name a texture the block did not use when it was opened.
      props.api.setTexturePaths(known => (known.includes(path) ? known : [...known, path]))
      props.api.setTexturePath(path)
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
                  <Empty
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
                  <Empty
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
                  <Empty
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
                      props.api.setStudioFocus('behaviour')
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
                  <Empty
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
                  <Empty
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
