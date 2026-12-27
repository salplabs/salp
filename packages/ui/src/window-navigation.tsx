import { For, Show } from 'solid-js'
import { Icon } from './primitives'
import { ToggleButton } from './toggle-button'
import { Tooltip } from './overlays/tooltip'
import { SectionHeader } from './section'
import { Empty } from './empty'
import type { SidebarWindowElement, SidebarWindowItem } from './window-model'

type NavigationProps = {
  elements: readonly SidebarWindowElement[]
  value: string | null
  collapsed: boolean
  query: string
  closed: readonly string[]
  label: string
  onSelect(item: SidebarWindowItem): void
  onExpandedChange(id: string, expanded: boolean): void
}
function NavigationItem(
  props: Pick<NavigationProps, 'value' | 'collapsed' | 'onSelect'> & { item: SidebarWindowItem }
) {
  return (
    <Tooltip
      content={props.item.label}
      disabled={!props.collapsed}
      placement="right"
      trigger={attributes => (
        <ToggleButton
          {...attributes}
          type="button"
          disabled={props.item.disabled}
          pressed={props.value === props.item.id}
          onPressedChange={() => props.onSelect(props.item)}
          variant="ghost"
          size="sm"
          aria-label={props.item.label}
          aria-description={props.item.disabledText}
          aria-current={props.value === props.item.id ? 'page' : undefined}
          class="min-h-9 w-full justify-start gap-2.5 px-2 py-1.5 text-start [&>[data-slot=label]]:flex-1"
          label={props.collapsed ? undefined : props.item.label}
          trailing={
            props.collapsed ||
            props.item.badge === undefined ||
            props.item.badge === '' ? undefined : (
              <span
                class="ms-auto rounded-full bg-[var(--salp-surface-muted)] px-1.5 text-3xs leading-4 tabular-nums text-[var(--salp-text-muted)]"
                data-slot="badge"
              >
                {props.item.badge}
              </span>
            )
          }
          leading={
            <Show when={props.item.icon}>
              <Icon name={props.item.icon!} size={16} style={{ color: props.item.iconColor }} />
            </Show>
          }
        />
      )}
    />
  )
}
export function WindowNavigation(props: NavigationProps) {
  return (
    <nav class="min-h-0 flex-1 space-y-1 overflow-auto px-2 pb-3" aria-label={props.label}>
      <For each={props.elements} keyed={entry => entry.id}>
        {entry => (
          <Show
            when={
              entry().type === 'category'
                ? (entry() as Extract<SidebarWindowElement, { type: 'category' }>)
                : null
            }
            fallback={
              <NavigationItem
                item={entry() as SidebarWindowItem}
                value={props.value}
                collapsed={props.collapsed}
                onSelect={props.onSelect}
              />
            }
          >
            {category => (
              <section>
                <Show when={!props.collapsed}>
                  <SectionHeader
                    title={category().label}
                    expanded={!!props.query.trim() || !props.closed.includes(category().id)}
                    onExpandedChange={expanded => props.onExpandedChange(category().id, expanded)}
                  />
                </Show>
                <Show
                  when={
                    props.collapsed || !!props.query.trim() || !props.closed.includes(category().id)
                  }
                >
                  <div class="space-y-0.5">
                    <For each={category().items} keyed={item => item.id}>
                      {item => (
                        <NavigationItem
                          item={item()}
                          value={props.value}
                          collapsed={props.collapsed}
                          onSelect={props.onSelect}
                        />
                      )}
                    </For>
                  </div>
                </Show>
              </section>
            )}
          </Show>
        )}
      </For>
      <Show when={!props.elements.length}>
        <Empty variant="inline" title="No matches" />
      </Show>
    </nav>
  )
}
