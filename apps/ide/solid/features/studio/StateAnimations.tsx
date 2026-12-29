import { createSignal, For, Show } from 'solid-js'
import { Button, Icon, Input, ToolbarButton } from '@salpland/ui'
import type { ControllerState } from '@salpland/editor-model'
type Animation = ControllerState['animations'][number]

/** Keep grouped weights together when a member is removed, including the first member. */
export function StateAnimations(props: {
  rows: Animation[]
  open?: (name: string) => void
  change: (rows: Animation[]) => void
}) {
  const [adding, setAdding] = createSignal(false)
  const [name, setName] = createSignal('')
  function add() {
    const key = name().trim()
    if (!key) return
    props.change([...props.rows, { name: key, weight: null }])
    setName('')
    setAdding(false)
  }
  function update(index: number, patch: Partial<Animation>) {
    const rows = props.rows.slice()
    rows[index] = { ...rows[index]!, ...patch }
    props.change(rows)
  }
  function remove(index: number) {
    const rows = props.rows.slice()
    const [removed] = rows.splice(index, 1)
    if (!removed?.grouped && rows[index]?.grouped) rows[index] = { ...rows[index]!, grouped: false }
    props.change(rows)
  }
  return (
    <div class="flex flex-col gap-1.5">
      <Show when={props.rows.length}>
        <div class="flex items-center gap-1 text-2xs text-[var(--salp-text-muted)]">
          <span class="flex-[2]">Alias</span>
          <span class="flex-[3]">Weight</span>
          <span class="w-6" />
          <Show when={props.open}>
            <span class="w-6" />
          </Show>
          <span class="w-6" />
        </div>
      </Show>
      <For each={props.rows} keyed={false}>
        {(row, index) => {
          const [alias, setAlias] = createSignal(() => row().name)
          const [weight, setWeight] = createSignal(() => row().weight ?? '')
          return (
            <div class="flex min-w-0 items-center gap-1">
              <div class="flex min-w-0 flex-[2] items-center gap-1">
                <Show when={row().grouped}>
                  <Icon
                    name="corner-down-right"
                    size="xs"
                    class="shrink-0 text-[var(--salp-text-muted)]"
                  />
                </Show>
                <Input
                  ariaLabel={'Animation ' + (index + 1)}
                  size="xs"
                  class="min-w-0 flex-1"
                  value={alias()}
                  onValueChange={setAlias}
                  inputProps={{
                    onBlur: () => {
                      const key = alias().trim()
                      if (key && key !== row().name) update(index, { name: key })
                      else setAlias(row().name)
                    }
                  }}
                />
              </div>
              <Input
                ariaLabel={'Weight for ' + row().name}
                size="xs"
                class="min-w-0 flex-[3] font-mono"
                value={weight()}
                onValueChange={setWeight}
                inputProps={{
                  placeholder: '1',
                  onBlur: () => {
                    const value = weight().trim() || null
                    if (value === null && (row().grouped || props.rows[index + 1]?.grouped))
                      setWeight(row().weight ?? '')
                    else if (value !== row().weight) update(index, { weight: value })
                  }
                }}
              />
              <Show
                fallback={<span class="w-6" />}
                when={index > 0 && row().weight !== null && props.rows[index - 1]?.weight !== null}
              >
                <ToolbarButton
                  size="xs"
                  icon={row().grouped ? 'unlink' : 'link'}
                  label={(row().grouped ? 'Ungroup ' : 'Group ') + row().name}
                  tooltip={row().grouped ? 'Ungroup' : 'Group weights'}
                  onClick={() => update(index, { grouped: !row().grouped })}
                />
              </Show>
              <Show when={props.open}>
                <ToolbarButton
                  size="xs"
                  label={'Open ' + row().name}
                  tooltip="Open animation"
                  icon="arrow-up-right"
                  onClick={() => props.open?.(row().name)}
                />
              </Show>
              <ToolbarButton
                size="xs"
                label={'Remove ' + row().name}
                tooltip="Remove animation"
                icon="x"
                onClick={() => remove(index)}
              />
            </div>
          )
        }}
      </For>
      <Show
        when={adding() || !props.rows.length}
        fallback={
          <Button
            variant="ghost"
            size="xs"
            icon="plus"
            label="Add animation"
            onClick={() => setAdding(true)}
          />
        }
      >
        <form
          class="flex items-center gap-1"
          onSubmit={event => {
            event.preventDefault()
            add()
          }}
        >
          <Input
            size="xs"
            class="min-w-0 flex-1"
            ariaLabel="New animation"
            value={name()}
            onValueChange={setName}
            inputProps={{ placeholder: 'Animation alias' }}
          />
          <Button size="xs" label="Add" disabled={!name().trim()} onClick={add} />
        </form>
      </Show>
    </div>
  )
}
