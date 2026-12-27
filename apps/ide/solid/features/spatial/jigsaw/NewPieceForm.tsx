import { createSignal, For, untrack } from 'solid-js'
import { Button, Input, NumberField } from '@salpland/ui'
import type { InspectorScope } from './inspectorModel'

const AXES = [
  { axis: 'x', label: 'Width' },
  { axis: 'y', label: 'Height' },
  { axis: 'z', label: 'Depth' }
] as const

/** A blank structure file that joins the pool at once; its blocks come next. */
export function NewPieceForm(props: { scope: InspectorScope; pool: string; onDone(): void }) {
  const scope = untrack(() => props.scope),
    e = scope.editor
  // Beside the pack's other pieces, else in a folder named after the structure.
  const folder = () => {
    const pack = e.model()?.behaviorPackRoot ?? 'BP'
    const root = `${pack ? `${pack}/` : ''}structures/`
    const sibling = e
      .model()
      ?.pools.get(props.pool)
      ?.elements.concat(...(e.model()?.graph.pools ?? []).map(pool => pool.elements))
      .find(element => element.structurePath?.startsWith(root))?.structurePath
    if (sibling) return sibling.slice(root.length).replace(/[^/]*$/, '')
    const name = e.structure()?.identifier.split(':')[1]
    return name ? `${name}/` : ''
  }
  const [name, setName] = createSignal(untrack(folder))
  const [size, setSize] = createSignal({ x: 7, y: 5, z: 7 })
  const valid = () =>
    /[a-z0-9]$/i.test(name().trim()) &&
    Object.values(size()).every(value => Number.isInteger(value) && value >= 1 && value <= 64)
  const create = async () => {
    if (!valid()) return
    const pool = untrack(() => props.pool)
    const path = await e.createPiece(pool, name(), size())
    if (path) props.onDone()
  }
  return (
    <form
      class="space-y-2 rounded-md border border-[var(--salp-border)] p-2"
      onSubmit={event => {
        event.preventDefault()
        scope.write(create)
      }}
    >
      <Input
        size="xs"
        label="Name"
        value={name()}
        onValueChange={setName}
        placeholder="ruins/hall"
      />
      <div class="grid grid-cols-3 gap-2">
        <For each={AXES}>
          {entry => (
            <NumberField
              size="xs"
              label={entry.label}
              value={size()[entry.axis]}
              min={1}
              max={64}
              onValueChange={value =>
                setSize(current => ({ ...current, [entry.axis]: value ?? 0 }))
              }
            />
          )}
        </For>
      </div>
      <div class="flex justify-end gap-1.5">
        <Button size="xs" variant="ghost" onClick={() => props.onDone()}>
          Cancel
        </Button>
        <Button size="xs" type="submit" tone="primary" disabled={!valid() || e.busy[0]()}>
          Create piece
        </Button>
      </div>
    </form>
  )
}
