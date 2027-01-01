import { createSignal, For, Show } from 'solid-js'
import { Button, InspectorSection, NumberScrubField, Select, VectorField } from '@salplabs/ui'
import {
  blockKey,
  boxSize,
  type Cell,
  type StudioBlock
} from '../../../app/features/voxel-studio/engine/studioTypes'
import type { SpatialRuntime } from './useSpatialRuntime'
import { readableName } from '@salplabs/json-source'

const DIRECTIONS: Record<string, Cell> = {
  'x+': { x: 1, y: 0, z: 0 },
  'x-': { x: -1, y: 0, z: 0 },
  'y+': { x: 0, y: 1, z: 0 },
  'y-': { x: 0, y: -1, z: 0 },
  'z+': { x: 0, y: 0, z: 1 },
  'z-': { x: 0, y: 0, z: -1 }
}
const DIRECTION_OPTIONS = [
  { label: 'East (+X)', value: 'x+' },
  { label: 'West (−X)', value: 'x-' },
  { label: 'Up (+Y)', value: 'y+' },
  { label: 'Down (−Y)', value: 'y-' },
  { label: 'South (+Z)', value: 'z+' },
  { label: 'North (−Z)', value: 'z-' }
]
export function SelectionPanel(props: { runtime: SpatialRuntime }) {
  const s = props.runtime.studio
  const [replaceFrom, setReplaceFrom] = createSignal<StudioBlock | null>(null),
    [direction, setDirection] = createSignal('x+'),
    [copies, setCopies] = createSignal(1)
  const selection = () => s.persisted.selection
  const used = () => {
    void props.runtime.source.revision()
    return props.runtime.source.usedBlocks()
  }
  const isUsed = (block: StudioBlock) => used().some(entry => blockKey(entry) === blockKey(block))
  /** The chosen block once none of it is left. It stays chosen: any other choice replaces more. */
  const replaced = () => {
    const block = replaceFrom()
    return block && !isUsed(block) ? block : null
  }
  const choices = () => (replaced() ? [...used(), replaced()!] : used())
  const origin = (next: number[]) => {
    const box = selection()
    if (!box) return
    const delta = {
      x: Math.round(next[0]!) - box.min.x,
      y: Math.round(next[1]!) - box.min.y,
      z: Math.round(next[2]!) - box.min.z
    }
    s.setSelection({
      min: { x: box.min.x + delta.x, y: box.min.y + delta.y, z: box.min.z + delta.z },
      max: { x: box.max.x + delta.x, y: box.max.y + delta.y, z: box.max.z + delta.z }
    })
  }
  const size = (next: number[]) => {
    const box = selection()
    if (box)
      s.setSelection({
        min: { ...box.min },
        max: {
          x: box.min.x + Math.max(1, Math.round(next[0]!)) - 1,
          y: box.min.y + Math.max(1, Math.round(next[1]!)) - 1,
          z: box.min.z + Math.max(1, Math.round(next[2]!)) - 1
        }
      })
  }
  const actions = [
    { label: 'Delete', icon: 'eraser', run: () => s.selectionOps.clear(), needsBlock: false },
    {
      label: 'Hollow',
      icon: 'square-dashed',
      run: () => s.selectionOps.hollow(),
      needsBlock: false
    },
    { label: 'Walls', icon: 'brick-wall', run: () => s.selectionOps.walls(), needsBlock: true },
    { label: 'Move', icon: 'move', run: () => s.moveSelection(), needsBlock: false }
  ]
  return (
    <Show when={selection()}>
      {box => (
        <>
          <InspectorSection density="dense" collapsible icon="move-3d" label="Region">
            <VectorField
              label="Position"
              value={[box().min.x, box().min.y, box().min.z]}
              onValueChange={origin}
              step={1}
            />
            <VectorField
              label="Size"
              value={[boxSize(box()).x, boxSize(box()).y, boxSize(box()).z]}
              onValueChange={size}
              min={1}
              step={1}
            />
          </InspectorSection>
          <InspectorSection density="dense" collapsible icon="hammer" label="Edit">
            <Button
              size="xs"
              variant="soft"
              icon="paint-bucket"
              class="w-full justify-start"
              disabled={!s.editable() || !s.activeBlock()}
              onClick={() => void s.selectionOps.fill()}
            >
              {s.activeBlock() ? `Fill with ${readableName(s.activeBlock()!.name)}` : 'Fill'}
            </Button>
            <div class="grid grid-cols-2 gap-1.5">
              <For each={actions}>
                {action => (
                  <Button
                    size="xs"
                    variant="soft"
                    icon={action.icon}
                    disabled={!s.editable() || (action.needsBlock && !s.activeBlock())}
                    onClick={() => void action.run()}
                  >
                    {action.label}
                  </Button>
                )}
              </For>
            </div>
          </InspectorSection>
          <InspectorSection density="dense" collapsible icon="replace" label="Replace">
            <Select
              size="xs"
              ariaLabel="Replace blocks"
              value={replaceFrom() ? blockKey(replaceFrom()!) : '__all__'}
              options={[
                { label: 'Any block', value: '__all__' },
                ...choices().map(block => ({
                  label: readableName(block.name),
                  value: blockKey(block)
                }))
              ]}
              onValueChange={value =>
                setReplaceFrom(() => choices().find(block => blockKey(block) === value) ?? null)
              }
            />
            <p class="text-2xs text-[var(--salp-text-muted)]">
              {replaced()
                ? `No ${readableName(replaced()!.name)} left to replace`
                : `Replace with ${s.activeBlock() ? readableName(s.activeBlock()!.name) : 'the active block'}`}
            </p>
            <Button
              size="xs"
              variant="soft"
              icon="replace"
              disabled={!s.editable() || !s.activeBlock() || !!replaced()}
              onClick={() => void s.selectionOps.replace(replaceFrom())}
            >
              Replace in selection
            </Button>
          </InspectorSection>
          <InspectorSection density="dense" collapsible icon="clipboard" label="Clipboard">
            <div class="grid grid-cols-3 gap-1.5">
              <Button size="xs" variant="soft" onClick={() => void s.copySelection()}>
                Copy
              </Button>
              <Button
                size="xs"
                variant="soft"
                disabled={!s.editable()}
                onClick={() => void s.cutSelection()}
              >
                Cut
              </Button>
              <Button
                size="xs"
                variant="soft"
                disabled={!s.editable() || !s.hasClipboard()}
                onClick={() => {
                  void s.pasteClipboard()
                  props.runtime.focus()
                }}
              >
                Paste
              </Button>
            </div>
            <Button
              size="xs"
              variant="soft"
              icon="copy-plus"
              disabled={!s.editable()}
              onClick={() => {
                void s.duplicateSelection()
                props.runtime.focus()
              }}
            >
              Duplicate
            </Button>
          </InspectorSection>
          <InspectorSection density="dense" collapsible icon="layers" label="Stack copies">
            <div class="grid grid-cols-[1fr_5rem] gap-1.5">
              <Select
                size="xs"
                ariaLabel="Stack direction"
                value={direction()}
                options={DIRECTION_OPTIONS}
                onValueChange={value => {
                  if (value) setDirection(value)
                }}
              />
              <NumberScrubField
                size="xs"
                ariaLabel="Copies"
                value={copies()}
                onValueChange={setCopies}
                min={1}
                max={64}
              />
            </div>
            <Button
              size="xs"
              variant="soft"
              icon="layers"
              disabled={!s.editable()}
              onClick={() => void s.selectionOps.stack(DIRECTIONS[direction()]!, copies())}
            >
              {`Stack ${copies()} ${copies() === 1 ? 'copy' : 'copies'}`}
            </Button>
          </InspectorSection>
        </>
      )}
    </Show>
  )
}
