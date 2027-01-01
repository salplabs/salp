import {
  children as resolveChildren,
  createMemo,
  createUniqueId,
  For,
  merge,
  onSettled,
  Show,
  untrack
} from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Badge } from './badge'
import { Icon } from './icon'
import { IconButton } from './button'
import { HOVER_SCOPE_CLASS, HoverActions, HoverScope, useInHoverScope } from './hover-actions'
import { IconToggleButton } from './toggle-button'
import { Menu, Tooltip, type MenuItem, type OverlayPlacement } from './overlays'
import type { SidebarAction, SidebarActionColor } from './sidebar-types'
import { classes } from './classes'

function actionTone(color?: SidebarActionColor) {
  return color === 'error' ? 'danger' : color === 'neutral' ? 'default' : color
}

type SectionMenuProps = {
  actions: readonly SidebarAction[]
  ariaLabel?: string
  size?: 'xs' | 'sm'
  /** Action bars admit only descriptors marked for overflow. Standalone menus admit all. */
  overflowOnly?: boolean
  disabled?: boolean
  placement?: OverlayPlacement
  class?: string
}

/** One shared mapping for action groups, availability, feedback and shortcuts. */
export function SectionMenu(props: SectionMenuProps) {
  let disposed = false
  let pendingActionId: string | undefined
  onSettled(() => () => {
    disposed = true
    pendingActionId = undefined
  })
  const currentAction = (id: string) =>
    untrack(() => {
      if (disposed || props.disabled) return undefined
      const action = props.actions.find(candidate => candidate.id === id)
      if (!action || !included(action) || action.disabled || action.loading) return undefined
      return { run: action.run, owner: action }
    })
  const runCurrent = (id: string) => {
    const action = currentAction(id)
    if (action) void Reflect.apply(action.run, action.owner, [])
  }
  const included = (action: SidebarAction) =>
    !action.hidden && (!props.overflowOnly || !!action.overflow)
  const filled = createMemo(() => props.actions.some(included))
  // Only an open menu reads its items.
  const groups = () => {
    const result: MenuItem[][] = []
    let previousGroup: string | undefined
    for (const action of props.actions) {
      if (!included(action)) continue
      if (!result.length || action.group !== previousGroup) result.push([])
      result[result.length - 1]!.push({
        id: action.id,
        label: action.label,
        iconName: action.icon,
        disabled: props.disabled || action.disabled,
        loading: action.loading,
        checked: action.active,
        shortcuts: action.kbds,
        danger: action.color === 'error',
        closeOnSelect: action.active === undefined,
        onSelect: () => {
          if (!currentAction(action.id)) return
          if (action.active !== undefined) runCurrent(action.id)
          else pendingActionId ??= action.id
        }
      })
      previousGroup = action.group
    }
    return result
  }
  return (
    <Show when={filled()}>
      <Menu
        groups={groups()}
        ariaLabel={props.ariaLabel ?? 'More Actions'}
        size={props.size ?? 'xs'}
        disabled={props.disabled}
        placement={props.placement}
        class={props.class}
        onAfterClose={() => {
          const id = pendingActionId
          pendingActionId = undefined
          if (id) runCurrent(id)
        }}
        renderTrigger={attributes => (
          <IconButton
            {...attributes}
            icon="ellipsis"
            label={props.ariaLabel ?? 'More Actions'}
            variant="ghost"
            size={props.size ?? 'xs'}
            disabled={props.disabled}
          />
        )}
      />
    </Show>
  )
}

type SectionActionsProps = {
  actions: readonly SidebarAction[]
  size?: 'xs' | 'sm'
  class?: JSX.ClassValue
  menuLabel?: string
}

/** Inline actions and their overflow share descriptor identity and native triggers. */
export function SectionActions(props: SectionActionsProps) {
  let disposed = false
  onSettled(() => () => {
    disposed = true
  })
  const inline = createMemo(() =>
    props.actions.filter(action => !action.hidden && !action.overflow)
  )
  return (
    <div
      class={classes(
        'salp-section-actions salp-sidebar-action-bar flex shrink-0 items-center gap-0.5',
        props.class
      )}
    >
      <For each={inline()} keyed={action => action.id}>
        {action => (
          <Tooltip
            content={action().label}
            shortcuts={action().kbds}
            trigger={attributes => {
              const control = merge(attributes, {
                get icon() {
                  return action().icon
                },
                get label() {
                  return action().label
                },
                get size() {
                  return props.size ?? 'xs'
                },
                variant: 'ghost' as const,
                get disabled() {
                  return action().disabled
                },
                get loading() {
                  return action().loading
                },
                get tone() {
                  return actionTone(action().color)
                }
              })
              const run = () => {
                if (!disposed && !action().disabled && !action().loading) void action().run()
              }
              return (
                <Show
                  when={action().active !== undefined}
                  fallback={<IconButton {...control} onClick={run} />}
                >
                  <IconToggleButton
                    {...control}
                    pressed={!!action().active}
                    onPressedChange={run}
                  />
                </Show>
              )
            }}
          />
        )}
      </For>
      <SectionMenu
        actions={props.actions}
        overflowOnly
        size={props.size}
        ariaLabel={props.menuLabel}
      />
    </div>
  )
}

type SectionHeaderProps = {
  title: JSX.Element
  icon?: string
  /** Replaces the icon. Keep this slot noninteractive; use headerActions for controls. */
  leading?: JSX.Element
  extra?: JSX.Element
  count?: number | null
  countLabel?: string
  tone?: SidebarActionColor
  /** Omit for a regular heading; controlled expanded state enables the toggle. */
  expanded?: boolean
  onExpandedChange?: (expanded: boolean) => void
  controlsId?: string
  actions?: readonly SidebarAction[]
  headerActions?: JSX.Element
  /** Show actions without hover; otherwise they appear while the enclosing panel, section or header is hovered. */
  actionsAlwaysVisible?: boolean
  /** Keep capability toggles available when their section is collapsed. */
  actionsWhenCollapsed?: boolean
  /** Accessible name of the toggle, when the title slot holds more than the name (such as meta text). */
  toggleLabel?: string
  class?: JSX.ClassValue
}

const HEADER = 'salp-section-header mx-1 my-0.5 flex h-8 shrink-0 items-center gap-1 px-1'
const HEADING =
  'flex min-h-6 min-w-0 flex-1 items-center gap-1.5 px-1 py-1 text-left text-2xs font-semibold text-[var(--salp-text-muted)]'
const TOGGLE =
  'salp-section-toggle cursor-pointer select-none rounded-md outline-none transition-[background-color,box-shadow] duration-100 motion-reduce:transition-none hover:bg-[var(--salp-state-hover)] hover:shadow-[var(--salp-shadow-raised)] focus-visible:bg-[var(--salp-state-hover)] focus-visible:text-[var(--salp-text-highlighted)] focus-visible:shadow-[var(--salp-shadow-raised)]'

/** The toggle owns both its hit area and paint; action controls remain siblings. */
export function SectionHeader(props: SectionHeaderProps) {
  const expanded = createMemo(() => props.expanded)
  // Inside a section or panel the whole region reveals the actions; a standalone header reveals its own.
  const ownScope = !useInHoverScope()
  const title = resolveChildren(() => props.title)
  const leading = resolveChildren(() => props.leading)
  const extra = resolveChildren(() => props.extra)
  const headerActions = resolveChildren(() =>
    expanded() !== false || props.actionsWhenCollapsed ? props.headerActions : undefined
  )
  const heading = resolveChildren(() => (
    <>
      <Show when={expanded() !== undefined}>
        <Icon
          name="chevron-right"
          size={12}
          class={classes(
            'transition-transform duration-[var(--salp-motion-normal)] ease-[var(--salp-ease)] motion-reduce:transition-none',
            { 'rotate-90': expanded() }
          )}
        />
      </Show>
      {leading() ?? (
        <Show when={props.icon}>
          <Icon
            name={props.icon!}
            size={14}
            class={classes({
              'text-[var(--salp-accent)]': props.tone === 'primary',
              'text-[var(--salp-success)]': props.tone === 'success',
              'text-[var(--salp-warning)]': props.tone === 'warning',
              'text-[var(--salp-danger)]': props.tone === 'error'
            })}
          />
        </Show>
      )}{' '}
      <span class={classes('salp-section-title truncate', !!extra() && 'max-w-[70%] shrink-0')}>
        {title()}
      </span>{' '}
      {extra()}
      <Show when={props.countLabel}>
        <span class="text-3xs font-normal tracking-normal normal-case">{props.countLabel}</span>
      </Show>
    </>
  ))
  return (
    <div class={classes(HEADER, ownScope && HOVER_SCOPE_CLASS, props.class)}>
      <Show
        when={expanded() !== undefined}
        fallback={
          <div role="heading" aria-level={3} class={HEADING}>
            {heading()}
          </div>
        }
      >
        <button
          type="button"
          class={classes(HEADING, TOGGLE)}
          aria-label={props.toggleLabel}
          aria-expanded={expanded() ? 'true' : 'false'}
          aria-controls={props.controlsId}
          onClick={() => props.onExpandedChange?.(!untrack(expanded))}
        >
          {heading()}
        </button>
      </Show>
      <Show
        when={
          (expanded() !== false || props.actionsWhenCollapsed) &&
          (headerActions() || props.actions?.some(action => !action.hidden))
        }
      >
        <HoverActions class="salp-section-header-actions" visible={props.actionsAlwaysVisible}>
          {headerActions()}
          <Show when={props.actions?.length}>
            <SectionActions actions={props.actions ?? []} size="xs" />
          </Show>
        </HoverActions>
      </Show>
      <Show when={(props.count ?? 0) > 0}>
        <Badge size="xs" label={props.count!} />
      </Show>
    </div>
  )
}

type PanelSectionProps = {
  title: string
  icon?: string
  tone?: SidebarActionColor
  /** After the title, such as meta text or a status chip. */
  extra?: JSX.Element
  count?: number | null
  countLabel?: string
  /** Omit for a static section; a boolean makes the header its toggle. */
  open?: boolean
  onOpenChange?: (open: boolean) => void
  actions?: readonly SidebarAction[]
  headerActions?: JSX.Element
  actionsAlwaysVisible?: boolean
  actionsWhenCollapsed?: boolean
  /** Names the section region itself. */
  ariaLabel?: string
  /** Names the collapsible body region and the toggle. */
  bodyLabel?: string
  /** Drawn before the header, such as a resize handle. */
  before?: JSX.Element
  bodyClass?: JSX.ClassValue
  class?: JSX.ClassValue
  style?: JSX.CSSProperties
  ref?: (element: HTMLElement) => void
  sectionId?: string
  children?: JSX.Element
}

/**
 * One section of a sidebar or inspector: a divider above it, the shared
 * header (title, chevron toggle, actions revealed while the section is
 * hovered or focused) and its body, hidden while collapsed.
 */
export function PanelSection(props: PanelSectionProps) {
  const bodyId = `salp-section-${createUniqueId()}`
  const collapsible = () => props.open !== undefined
  /** A body that nobody opened yet costs nothing. After that it keeps its state while hidden. */
  const opened = createMemo<boolean>(before => before || props.open !== false)
  return (
    <section
      ref={element => props.ref?.(element)}
      aria-label={props.ariaLabel}
      data-section-id={props.sectionId}
      style={props.style}
      class={classes(
        'salp-panel-section relative flex flex-col [&:not(:first-child)]:border-t [&:not(:first-child)]:border-[var(--salp-divider-color)]',
        HOVER_SCOPE_CLASS,
        props.class
      )}
    >
      {props.before}
      <HoverScope>
        <SectionHeader
          title={props.title}
          icon={props.icon}
          tone={props.tone}
          count={props.count}
          countLabel={props.countLabel}
          extra={props.extra}
          expanded={props.open}
          controlsId={collapsible() ? bodyId : undefined}
          toggleLabel={props.bodyLabel}
          actions={props.actions}
          headerActions={props.headerActions}
          actionsAlwaysVisible={props.actionsAlwaysVisible}
          actionsWhenCollapsed={props.actionsWhenCollapsed}
          onExpandedChange={value => props.onOpenChange?.(value)}
        />
      </HoverScope>
      <div
        id={bodyId}
        role={collapsible() && props.bodyLabel ? 'region' : undefined}
        aria-label={collapsible() ? props.bodyLabel : undefined}
        class={props.bodyClass}
        hidden={props.open === false}
      >
        <Show when={opened()}>{props.children}</Show>
      </div>
    </section>
  )
}
