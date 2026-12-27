import { createMemo, createSignal, onCleanup, Show } from 'solid-js'
import { Button, Empty, EmptyState, SidebarNotice } from '@salpland/ui'
import {
  addFlowerPottable,
  blockVisualEdits,
  blockVisuals,
  isFlowerPottable,
  readBlockVisual,
  type BlockVisual
} from '@salpland/editor-model'
import { LookDraws, OwnershipNotice } from './ModelLookCard'
import { ModelLookGeometry } from './ModelLookLayers'
import { ModelLookMaterialInstances } from './ModelLookMaterialInstances'
import { ModelLookRules, type LookRuleList } from './ModelLookRules'
import { useBoneNames, type LookCard } from './ModelLookShared'
import type { ModelPreviewController } from './useModelRuntime'

/** How Parts and the inspector name a block visual. */
export function blockVisualLabel(visual: BlockVisual): string {
  if (visual.kind === 'item') return 'Item'
  if (visual.kind === 'embedded') return 'Embedded'
  if (visual.permutation === null) return 'Placed'
  return visual.condition ?? `Permutation ${visual.permutation + 1}`
}

/**
 * One of a block's visuals in the Look panel, built from the same sections
 * as a render controller: when it draws, its geometry, its visible parts and
 * its material instances. Every change is one undo step in the block file.
 */
export function ModelBlockLook(props: { preview: ModelPreviewController; id: string }) {
  const exposed = () => props.preview.exposed
  onCleanup(() => exposed().highlightBones(null))
  const bones = useBoneNames(props.preview)
  const [error, setError] = createSignal<string | null>(null)
  const document = () => exposed().blockDocument()
  // The card stays on its visual while the block reloads after an edit.
  let last: BlockVisual | undefined
  const visual = createMemo(
    () => (last = blockVisuals(document()).find(entry => entry.id === props.id) ?? last)
  )
  const model = createMemo(() => {
    const current = visual()
    return current ? readBlockVisual(current, document()) : null
  })
  const edits = createMemo(() => {
    const current = visual()
    return current ? blockVisualEdits(current) : null
  })
  const card: LookCard = {
    preview: props.preview,
    get id() {
      return props.id
    },
    bones,
    editable: () => !!exposed().blockFile(),
    filePath: () => exposed().blockFile() ?? undefined,
    change: change => void exposed().editBlock(change).then(setError),
    truth: expression => exposed().evaluateBlock(expression)
  }
  const visibility = (): LookRuleList => ({
    label: 'Visible parts',
    icon: 'eye-off',
    noun: 'visibility rule',
    description: 'Show a bone only while its condition holds.',
    placeholder: 'bone',
    rules: () => model()?.boneVisibility ?? [],
    movable: () => false,
    edits: edits()!.boneVisibility,
    value: { kind: 'condition' }
  })
  const geometries = () => {
    const current = model()?.geometry
    const known = exposed().blockGeometries()
    return [...(current && !known.includes(current) ? [current] : []), ...known].map(id => ({
      value: id,
      label: id
    }))
  }
  // Where the block cannot change here, and which file says so.
  const locked = () =>
    exposed().canWriteProject() && !exposed().blockFile()
      ? { error: 'Vanilla block. It can’t be edited here.' }
      : undefined

  return (
    <Show
      when={visual()}
      fallback={
        <EmptyState
          variant="sidebar"
          icon="box"
          title="No such look"
          description="This block no longer has that visual."
        />
      }
    >
      {current => (
        <section
          aria-label={`Block visual ${blockVisualLabel(current())}`}
          class="flex min-w-0 flex-col"
        >
          <Show when={error()}>
            {message => (
              <Empty variant="inline" tone="danger" icon="circle-alert" description={message()} />
            )}
          </Show>
          <OwnershipNotice target={locked()} writable={exposed().canWriteProject()} />
          <Show when={current().kind !== 'placed' && current().permutation !== null}>
            <SidebarNotice tone="warning">The game may ignore this in a permutation.</SidebarNotice>
          </Show>
          <Show
            when={current().kind === 'embedded' && !isFlowerPottable(document()) && card.editable()}
          >
            <SidebarNotice
              tone="warning"
              actions={
                <Button
                  size="xs"
                  variant="soft"
                  icon="plus"
                  onClick={() => card.change(addFlowerPottable)}
                >
                  Add
                </Button>
              }
            >
              Only shows in a pot with minecraft:flower_pottable.
            </SidebarNotice>
          </Show>
          {/* Only a permutation has a condition to edit; the header says where the others show. */}
          <Show when={current().permutation !== null}>
            <LookDraws
              card={card}
              condition={() => current().condition}
              filePath={card.filePath}
              drawn={() => card.truth(current().condition)}
              commit={value => card.change(text => edits()!.setCondition(text, value))}
            />
          </Show>
          <Show
            when={current().declared}
            fallback={
              <SidebarNotice
                actions={
                  <Show when={card.editable()}>
                    <Button
                      size="xs"
                      variant="soft"
                      icon="copy"
                      onClick={() => card.change(text => edits()!.adoptPlaced(text))}
                    >
                      Give it its own
                    </Button>
                  </Show>
                }
              >
                Uses the placed block's look.
              </SidebarNotice>
            }
          >
            <ModelLookGeometry
              card={card}
              value={() => model()?.geometry ?? ''}
              options={geometries}
              molang={false}
              placeholder="Pick a geometry…"
              commit={identifier => card.change(text => edits()!.setGeometry(text, identifier))}
            />
            <ModelLookRules card={card} list={visibility()} />
            <ModelLookMaterialInstances
              card={card}
              materials={() => model()?.materials ?? []}
              edits={edits()!}
              textures={() => exposed().terrainTextures()}
            />
          </Show>
        </section>
      )}
    </Show>
  )
}
