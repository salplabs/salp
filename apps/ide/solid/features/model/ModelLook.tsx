import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js'
import { TooltipArea, Badge, Empty, EmptyState, InspectorSection, Switch } from '@salpland/ui'
import type { RenderFrame } from '@salpland/model-viewer/core'
import { fieldLiteral, readRenderController, renderControllerEdits } from '@salpland/editor-model'
import { setDescriptionValue } from '../../../app/features/model/entityDescriptionEdits'
import { ModelLookArrays } from './ModelLookArrays'
import { LookDraws, OwnershipNotice } from './ModelLookCard'
import { ModelLookGeometry, ModelLookLayers, renderControllerGeometry } from './ModelLookLayers'
import { ModelLookRules, renderControllerRules } from './ModelLookRules'
import { ModelLookLighting, ModelLookTints, ModelLookUvAnim } from './ModelLookTints'
import { isObject, useBoneNames, type LookController } from './ModelLookShared'
import type { ModelPreviewController } from './useModelRuntime'

/**
 * The entity's render controllers in Paint: whether each draws now, the
 * geometry and texture layers it picks, its texture arrays as galleries
 * (the picked entry marked), its material rules and its part visibility,
 * each condition with its value now.
 */
export function ModelLook(props: {
  preview: ModelPreviewController
  /** Show only this render controller (picked in Parts). */
  only?: string
  /** The entity now draws its own copy, `id`, in place of the one shown. */
  onDuplicated?: (id: string) => void
}) {
  const exposed = () => props.preview.exposed
  onCleanup(() => exposed().highlightBones(null))
  const [frame, setFrame] = createSignal<RenderFrame | null>(null)
  const [values, setValues] = createSignal<Record<string, number | null>>({})

  const description = createMemo(() => {
    const value = exposed().entity()?.definition?.description
    return isObject(value) ? value : {}
  })
  const controllers = createMemo(() => {
    const entries = Array.isArray(description().render_controllers)
      ? (description().render_controllers as unknown[])
      : []
    const definitions = exposed().entity()?.definition?.renderControllers ?? {}
    return entries.flatMap((entry, index) => {
      const [id, condition] =
        typeof entry === 'string'
          ? [entry, null]
          : isObject(entry)
            ? (Object.entries(entry)[0] ?? [null, null])
            : [null, null]
      if (typeof id !== 'string' || (props.only && id !== props.only)) return []
      const controller = definitions[id]
      return [
        {
          id,
          index,
          /** The entity names several controllers in this entry's object. */
          shared: isObject(entry) && Object.keys(entry).length > 1,
          condition: typeof condition === 'string' ? condition : null,
          controller: isObject(controller) ? controller : {}
        }
      ]
    })
  })
  const controllerIds = createMemo(() => [...new Set(controllers().map(entry => entry.id))])
  const expressions = createMemo(() => {
    const list = new Set<string>()
    for (const { condition, controller } of controllers()) {
      if (condition) list.add(condition)
      for (const rule of Array.isArray(controller.part_visibility)
        ? controller.part_visibility
        : [])
        if (isObject(rule))
          for (const value of Object.values(rule)) if (typeof value === 'string') list.add(value)
    }
    return [...list]
  })

  const bones = useBoneNames(props.preview)
  const poll = setInterval(() => {
    setFrame(exposed().renderFrame())
    const next: Record<string, number | null> = {}
    for (const expression of expressions()) next[expression] = exposed().evaluateEntity(expression)
    if (JSON.stringify(next) !== JSON.stringify(values())) setValues(next)
  }, 250)
  onCleanup(() => clearInterval(poll))

  // Who else draws each controller, or why it cannot change here (vanilla), once known.
  const [targets, setTargets] = createSignal<
    Record<string, { path: string; users: string[] } | { error: string }>
  >({})
  createEffect(
    () => [controllers().map(entry => entry.id), exposed().entity()] as const,
    ([ids]) => {
      if (!exposed().canWriteProject()) return
      let alive = true
      for (const id of ids)
        void exposed()
          .renderControllerToEdit(id)
          .then(target => {
            if (alive) setTargets(current => ({ ...current, [id]: target }))
          })
      return () => {
        alive = false
      }
    }
  )
  const locked = (id: string) => {
    const target = targets()[id]
    return target && 'error' in target ? target.error : null
  }
  const editable = (id: string) => exposed().canWriteProject() && !!targets()[id] && !locked(id)
  const [editError, setEditError] = createSignal<string | null>(null)
  /** Edit a render controller's file, save it and run the entity again. */
  const edit = async (id: string, change: (text: string) => string | null) =>
    setEditError(await exposed().editRenderController(id, change))
  const [duplicating, setDuplicating] = createSignal(false)
  const duplicate = async (id: string) => {
    setDuplicating(true)
    const result = await exposed().duplicateRenderController(id)
    setDuplicating(false)
    if ('error' in result) return setEditError(result.error)
    setEditError(null)
    props.onDuplicated?.(result.id)
  }

  const truth = (expression: string | boolean | null | undefined) => {
    if (expression === null || expression === undefined || typeof expression === 'boolean')
      return expression ?? true
    // A literal (`true`, `0`) is its own value; only Molang is evaluated.
    const literal = fieldLiteral(expression)
    if (typeof literal === 'boolean') return literal
    if (typeof literal === 'number') return literal !== 0
    const value = values()[expression]
    return value === null || value === undefined ? null : value !== 0
  }
  const passOf = (id: string) => frame()?.passes.find(entry => entry.controller === id) ?? null
  const layersOf = (id: string) => {
    const current = frame()
    if (!current) return []
    return passOf(id)?.textures ?? current.textures
  }
  const entityNames = (key: string) => {
    const value = description()[key]
    return isObject(value) ? value : {}
  }
  /** When the entity draws a controller: empty draws it always. */
  const setCondition = async (
    entry: { id: string; index: number; shared: boolean },
    value: string
  ) => {
    const condition = value.trim()
    setEditError(
      await exposed().editEntity(text =>
        entry.shared
          ? setDescriptionValue(
              text,
              ['render_controllers', entry.index, entry.id],
              condition || 'true'
            )
          : setDescriptionValue(
              text,
              ['render_controllers', entry.index],
              condition ? { [entry.id]: condition } : entry.id
            )
      )
    )
  }

  return (
    <div class="flex min-w-0 flex-col">
      <Show when={editError()}>
        {message => (
          <Empty variant="inline" tone="danger" icon="circle-alert" description={message()} />
        )}
      </Show>
      <Show
        when={controllers().length}
        fallback={
          <EmptyState
            variant="sidebar"
            icon="layers"
            title="No render controllers"
            description="None listed, so the default geometry and texture are drawn."
          />
        }
      >
        <For each={controllerIds()}>
          {id => {
            // Sections stay while the entity reloads after an edit; the entry follows it.
            let last: ReturnType<typeof controllers>[number] | undefined
            const entry = () =>
              (last = controllers().find(candidate => candidate.id === id) ?? last)!
            const target = () => targets()[id]
            const model = createMemo(() => readRenderController(id, entry().controller))
            const look: LookController = {
              preview: props.preview,
              id,
              model,
              controller: () => entry().controller,
              bones,
              editable: () => editable(id),
              filePath: () => {
                const current = target()
                return current && 'path' in current ? current.path : undefined
              },
              change: change => void edit(id, change),
              edit: change => {
                const edits = renderControllerEdits(id)
                void edit(id, text => change(edits, text))
              },
              textures: () => entityNames('textures'),
              geometries: () => entityNames('geometry'),
              materials: () => entityNames('materials'),
              truth
            }
            return (
              <section aria-label={`Render controller ${id}`} class="flex min-w-0 flex-col">
                <OwnershipNotice
                  target={target()}
                  writable={exposed().canWriteProject()}
                  busy={duplicating()}
                  onDuplicate={() => void duplicate(id)}
                />
                <LookDraws
                  card={look}
                  condition={() => entry().condition}
                  filePath={() => exposed().entityOwnerPath() ?? undefined}
                  editable={() => exposed().canWriteProject()}
                  drawn={() => truth(entry().condition)}
                  commit={value => void setCondition(entry(), value)}
                />
                <ModelLookGeometry
                  card={look}
                  {...renderControllerGeometry(look)}
                  molang
                  placeholder="Geometry.default"
                  drawing={() => passOf(id)?.geometry ?? null}
                />
                <ModelLookLayers look={look} drawn={() => layersOf(id)} />
                <ModelLookArrays look={look} drawn={() => layersOf(id)} />
                <ModelLookRules card={look} list={renderControllerRules(look, 'materials')} />
                <ModelLookRules card={look} list={renderControllerRules(look, 'part_visibility')} />
                <ModelLookTints look={look} />
                <ModelLookUvAnim look={look} />
                <ModelLookLighting look={look} />
              </section>
            )
          }}
        </For>
      </Show>
      <Show when={exposed().textureLayers().length > 1}>
        <InspectorSection
          label="Layers"
          icon="layers"
          density="dense"
          collapsible
          description="Hide a layer to paint the one under it."
        >
          <ol aria-label="Layers drawn" class="m-0 flex list-none flex-col-reverse gap-1 p-0">
            <For each={exposed().textureLayers()}>
              {(layer, index) => (
                <li class="flex min-w-0 items-center gap-2 text-2xs">
                  <TooltipArea class="min-w-0 flex-1 truncate font-mono" content={layer}>
                    {layer.split('/').pop()}
                  </TooltipArea>
                  <Show
                    when={index() > 0}
                    fallback={<Badge size="xs" variant="soft" label="Base" />}
                  >
                    <Switch
                      ariaLabel={`Draw ${layer}`}
                      size="sm"
                      checked={!exposed().hiddenLayers().has(layer)}
                      onCheckedChange={shown => exposed().setLayerHidden(layer, !shown)}
                    />
                  </Show>
                </li>
              )}
            </For>
          </ol>
        </InspectorSection>
      </Show>
    </div>
  )
}
