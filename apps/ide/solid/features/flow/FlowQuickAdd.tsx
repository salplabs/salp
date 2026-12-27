import { createMemo, createSignal, Show } from 'solid-js'
import { Kbd, Popover, QuickPick } from '@salpland/ui'
import { flowQuickAddSections } from '../../../app/features/flow/flowQuickAdd'
import type { FlowSnapshot, FlowCommands } from './contracts'

export function FlowQuickAdd(props: { state: FlowSnapshot; commands: FlowCommands }) {
  const [query, setQuery] = createSignal('')
  const sections = createMemo(() =>
    flowQuickAddSections(
      props.state.quickAddSources,
      query(),
      props.state.quickAdd?.context ?? 'any'
    )
  )
  const title = () =>
    ({
      any: 'Add node',
      response: 'Add response',
      'event-response': 'Add response or condition',
      filter: 'Add condition',
      event: 'Trigger event',
      group: 'Change component group',
      component: 'Add component'
    })[props.state.quickAdd?.context ?? 'any']
  const placeholder = () =>
    ({
      any: 'Search components, events, responses, filters…',
      response: 'Search responses…',
      'event-response': 'Search responses and filters…',
      filter: 'Search filters…',
      component: 'Search components…',
      event: 'Search events or type a new event name…',
      group: 'Search groups or type a new group name…'
    })[props.state.quickAdd?.context ?? 'any']
  const [anchor, setAnchor] = createSignal<HTMLElement>()
  const point = () => {
    const at = props.state.quickAdd?.screen ?? { x: 0, y: 0 }
    return { left: `${at.x}px`, top: `${at.y}px` }
  }
  return (
    <>
      {/* The canvas point the picker opens at; ui-sdk keeps it on screen. */}
      <span
        ref={setAnchor}
        aria-hidden="true"
        class="pointer-events-none absolute size-0"
        style={point()}
      />
      <Show when={anchor()}>
        {element => (
          <Popover
            open
            onOpenChange={open => {
              if (!open) props.commands.call('closeQuickAdd')
            }}
            anchor={element()}
            variant="bare"
            ariaLabel={title()}
            class="w-[min(20rem,calc(100vw-1rem))]"
          >
            <div
              class="flex max-h-96 flex-col rounded-xl border border-[var(--salp-border)] bg-[var(--salp-surface)] shadow-xl"
              data-flow-overlay
              onPointerDown={event => event.stopPropagation()}
              onWheel={event => event.stopPropagation()}
              onDblClick={event => event.stopPropagation()}
              onKeyDown={event => event.stopPropagation()}
              onContextMenu={event => {
                event.preventDefault()
                event.stopPropagation()
              }}
            >
              <QuickPick
                class="max-h-96"
                label={title()}
                listLabel="Matching Flow nodes"
                placeholder={placeholder()}
                query={query()}
                onQueryChange={setQuery}
                sections={sections()}
                onSelect={item => props.commands.call('runQuickAdd', item)}
                onEscape={() => props.commands.call('closeQuickAdd')}
                inputRef={element => {
                  // Opened from the canvas, not a trigger, so the picker takes focus itself.
                  queueMicrotask(() => {
                    if (element.isConnected) element.focus({ preventScroll: true })
                  })
                }}
                emptyText="No matching nodes."
                trailing={<Kbd value="Escape" size="xs" />}
              />
            </div>
          </Popover>
        )}
      </Show>
    </>
  )
}
