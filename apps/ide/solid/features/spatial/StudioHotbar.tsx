import { For, Show } from 'solid-js'
import { Icon, ToggleButton, Tooltip, VIEWPORT_GLASS } from '@salpland/ui'
import { BlockIcon } from './BlockBrowser'
import type { SpatialRuntime } from './useSpatialRuntime'
import { readableName } from '@salpland/json-source'

export function StudioHotbar(props: { runtime: SpatialRuntime }) {
  const s = props.runtime.studio
  let accumulated = 0
  const browse = (index: number) => {
    s.selectSlot(index)
    props.runtime.layout.activate('blocks')
  }
  return (
    <div class="pointer-events-auto flex flex-col items-center gap-1">
      <Show when={s.activeBlock()}>
        <span
          class={`${VIEWPORT_GLASS} rounded-md px-2 py-0.5 text-2xs font-medium text-[var(--salp-text-highlighted)]`}
        >
          {readableName(s.activeBlock()!.name)}
        </span>
      </Show>
      <div
        role="group"
        aria-label="Hotbar"
        class={`${VIEWPORT_GLASS} flex max-w-full gap-1 overflow-x-auto rounded-xl p-1`}
        onWheel={event => {
          event.preventDefault()
          event.stopPropagation()
          accumulated +=
            Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX
          if (Math.abs(accumulated) < (event.deltaMode === 0 ? 40 : 1)) return
          s.selectSlot(
            (s.persisted.hotbar.active + Math.sign(accumulated) + s.persisted.hotbar.slots.length) %
              s.persisted.hotbar.slots.length
          )
          accumulated = 0
        }}
      >
        <For each={s.persisted.hotbar.slots}>
          {(slot, index) => (
            <Tooltip
              content={slot ? readableName(slot.name) : 'Empty slot'}
              trigger={attributes => (
                <ToggleButton
                  {...attributes}
                  aria-label={`Hotbar ${index() + 1}: ${slot ? readableName(slot.name) : 'Empty'}`}
                  pressed={s.persisted.hotbar.active === index()}
                  onPressedChange={() => {
                    if (slot) {
                      s.selectSlot(index())
                      props.runtime.focus()
                    } else browse(index())
                  }}
                  onDblClick={() => browse(index())}
                  onContextMenu={event => {
                    event.preventDefault()
                    browse(index())
                  }}
                  class="relative size-11! shrink-0 p-0!"
                >
                  <Show when={slot} fallback={<Icon name="plus" size="sm" />}>
                    {block => (
                      <BlockIcon
                        block={block()}
                        icons={s.icons}
                        revision={props.runtime.iconRevision()}
                        size={34}
                      />
                    )}
                  </Show>
                  <span class="absolute left-1 top-0.5 text-4xs text-[var(--salp-text-muted)]">
                    {index() + 1}
                  </span>
                </ToggleButton>
              )}
            />
          )}
        </For>
      </div>
    </div>
  )
}
