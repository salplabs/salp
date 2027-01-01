import { createMemo, For, Show } from 'solid-js'
import { Badge, ContextMenu, Divider, Icon, Tooltip, ToolbarButton, classes } from '@salplabs/ui'
import type { WorkbenchCommands, WorkbenchState } from '../host'
import type { IdeNavigationItem } from '../ideNavigation'
import { shellStyles as s } from './shell.styles'

const railTooltipPlacement = (side?: 'left' | 'right') => (side === 'right' ? 'left' : 'right')

export function NavigationButton(props: {
  item: IdeNavigationItem
  onSelect: WorkbenchCommands['selectNavigation']
  mobile?: boolean
  railSide?: 'left' | 'right'
}) {
  return (
    <Tooltip
      content={props.item.label}
      shortcuts={props.item.kbds}
      placement={props.mobile ? 'top' : railTooltipPlacement(props.railSide)}
      trigger={attributes => (
        <button
          {...attributes}
          type="button"
          class={s.navigationButton}
          aria-label={props.item.label}
          aria-pressed={props.item.active ? 'true' : 'false'}
          aria-current={props.mobile && props.item.active ? 'page' : undefined}
          // Disabled stays focusable, so keyboard users still reach its tooltip.
          aria-disabled={props.item.disabled ? 'true' : undefined}
          data-active={props.item.active ? '' : undefined}
          data-region={props.item.region}
          data-mobile={props.mobile ? '' : undefined}
          onClick={() => {
            if (!props.item.disabled) props.onSelect(props.item)
          }}
        >
          <Icon name={props.item.icon ?? 'panel-left'} size={18} />
          <Show when={props.item.badge}>
            <Badge
              label={props.item.badge}
              max={99}
              shape="pill"
              tone="primary"
              variant="solid"
              size="xs"
              class={classes(s.navigationBadge, props.mobile && s.mobileNavigationBadge)}
            />
          </Show>
        </button>
      )}
    />
  )
}
function ActivityItem(props: {
  item: IdeNavigationItem
  onSelect: WorkbenchCommands['selectNavigation']
  railSide?: 'left' | 'right'
}) {
  return (
    <Show
      when={props.item.move}
      fallback={
        <NavigationButton item={props.item} onSelect={props.onSelect} railSide={props.railSide} />
      }
    >
      {move => (
        <ContextMenu
          ariaLabel={`${props.item.label} location`}
          groups={[
            [{ id: 'move', label: move().label, iconName: move().icon, onSelect: move().run }]
          ]}
        >
          <NavigationButton item={props.item} onSelect={props.onSelect} railSide={props.railSide} />
        </ContextMenu>
      )}
    </Show>
  )
}
export function ActivityBar(props: {
  state: Pick<WorkbenchState, 'navigation' | 'colorMode'>
  commands: Pick<WorkbenchCommands, 'selectNavigation' | 'runAction'>
}) {
  const ordered = createMemo(() => {
    const items = props.state.navigation.primary
    const side = props.state.navigation.railSide ?? 'left'
    return [
      ...items.filter(item => !item.region),
      ...items.filter(item => item.region === side),
      ...items.filter(item => item.region && item.region !== side)
    ]
  })
  return (
    <nav
      class={s.activity}
      data-side={props.state.navigation.railSide ?? 'left'}
      aria-label="Activity bar"
    >
      <div class={s.activityMain}>
        <For each={ordered()} keyed={item => item.id}>
          {(item, index) => (
            <>
              <Show
                when={
                  index() > 0 &&
                  !!item().region &&
                  !!ordered()[index() - 1]?.region &&
                  ordered()[index() - 1]?.region !== item().region
                }
              >
                <Divider decorative spacing="none" class={s.railDivider} />
              </Show>
              <ActivityItem
                item={item()}
                onSelect={props.commands.selectNavigation}
                railSide={props.state.navigation.railSide}
              />
            </>
          )}
        </For>
      </div>
      <div class={s.activityFooter}>
        <ToolbarButton
          icon={props.state.colorMode === 'dark' ? 'sun' : 'moon'}
          label="Toggle color mode"
          placement={railTooltipPlacement(props.state.navigation.railSide)}
          variant="ghost"
          size="sm"
          onClick={() => props.commands.runAction('work.toggleColorMode')}
        />
        <For each={props.state.navigation.footer} keyed={item => item.id}>
          {item => (
            <ActivityItem
              item={item()}
              onSelect={props.commands.selectNavigation}
              railSide={props.state.navigation.railSide}
            />
          )}
        </For>
      </div>
    </nav>
  )
}
