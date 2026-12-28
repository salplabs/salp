import { Empty, type EmptyProps } from './empty'
import {
  children as resolveChildren,
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  onCleanup,
  onSettled,
  Show,
  untrack
} from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Input as UiInput } from '@ui-sdk/solid/input'
import { Icon, Progress } from './primitives'
import { ToolbarButton, ToolbarToggleButton } from './toolbar'
import { Input } from './controls'
import { ToggleGroup } from './toggle-group'
import { Divider } from './layout'
import { Tooltip } from './overlays'
import { PanelSection, SectionActions } from './section'
import { HOVER_SCOPE_CLASS, HoverActions } from './hover-actions'
import { useSidebarSections } from './sidebar-sections'
import type { SidebarAction, SidebarFilterToggle } from './sidebar-types'
import { classes } from './classes'

export type SidebarInlineMessage = { text: string; severity: 'error' | 'warning' }

/** Owns just the input's focus and settlement; project validation stays with the bridge. */
export function SidebarInlineInput(props: {
  value: string
  label: string
  message?: SidebarInlineMessage | null
  selectStem?: boolean
  pending?: boolean
  onValueChange: (value: string) => void
  onCommit: () => void
  onCancel: () => void
}) {
  const messageId = `explorer-input-${createUniqueId()}`
  const [inputElement, setInputElement] = createSignal<HTMLInputElement | undefined>(undefined, {
    ownedWrite: true
  })
  const value = createMemo(() => props.value)
  const message = createMemo(() => props.message)
  const pending = createMemo(() => props.pending)
  const selectStem = createMemo(() => props.selectStem)
  let settled = false
  const currentInput = () =>
    untrack(() => ({ pending: pending(), message: message(), value: value() }))
  const commit = () => {
    const current = currentInput()
    if (settled || current.pending || current.message?.severity === 'error') return
    settled = true
    props.onCommit()
  }
  const cancel = () => {
    if (settled || currentInput().pending) return
    settled = true
    props.onCancel()
  }
  // Enter or Escape ends the edit from the keyboard, so focus goes back to the row or list that
  // held the input instead of dropping to the page once the input unmounts.
  // A click before a slow settle unmounts the input means the person moved on.
  let returnFocus: HTMLElement[] = []
  const forgetReturn = () => {
    returnFocus = []
    document.removeEventListener('pointerdown', forgetReturn, true)
  }
  const settleFromKeyboard = (settle: () => void) => {
    const holders: HTMLElement[] = []
    for (let node = untrack(inputElement)?.parentElement; node; node = node.parentElement) {
      if (node.hasAttribute('tabindex')) holders.push(node)
    }
    returnFocus = holders
    document.addEventListener('pointerdown', forgetReturn, true)
    settle()
    if (!settled) forgetReturn()
  }
  onCleanup(() => {
    const holders = returnFocus
    forgetReturn()
    if (!holders.length) return
    queueMicrotask(() => {
      const active = document.activeElement
      if (active && active !== document.body && active.isConnected) return
      holders.find(holder => holder.isConnected)?.focus({ preventScroll: true })
    })
  })
  let initialized = false
  createEffect(
    () => ({ input: inputElement(), selectStem: selectStem() }),
    ({ input, selectStem }) => {
      if (!input?.isConnected || initialized) return
      initialized = true
      input.focus()
      const dot = input.value.lastIndexOf('.')
      input.setSelectionRange(0, selectStem && dot > 0 ? dot : input.value.length)
    }
  )
  return (
    <span class="salp-sidebar-inline relative flex min-w-0 flex-1">
      <UiInput
        ref={setInputElement}
        value={value()}
        type="text"
        spellcheck={false}
        autocomplete="off"
        disabled={pending()}
        aria-label={props.label}
        aria-invalid={message()?.severity === 'error' ? 'true' : undefined}
        aria-describedby={message() ? messageId : undefined}
        class={classes(
          'h-5 w-full min-w-0 select-text rounded-sm border bg-[var(--salp-surface)] px-1 text-ui text-[var(--salp-text-highlighted)] outline-none',
          {
            'border-[var(--salp-danger)]': message()?.severity === 'error',
            'border-[var(--salp-warning)]': message()?.severity === 'warning',
            'border-[var(--salp-accent)]': !message()
          }
        )}
        onValueChange={value => props.onValueChange(value)}
        onKeyDown={event => {
          event.stopPropagation()
          if (event.isComposing) return
          if (event.key === 'Enter') {
            event.preventDefault()
            // Repeats of the key that opened this input must not commit it.
            if (event.repeat) return
            settleFromKeyboard(commit)
          }
          if (event.key === 'Escape') {
            event.preventDefault()
            settleFromKeyboard(cancel)
          }
        }}
        onMouseDown={event => event.stopPropagation()}
        onClick={event => event.stopPropagation()}
        onContextMenu={event => event.stopPropagation()}
        onBlur={() => {
          const current = currentInput()
          if (current.message?.severity === 'error' || !current.value.trim()) cancel()
          else commit()
        }}
      />
      <Show when={message()}>
        {message => (
          <span
            id={messageId}
            role="alert"
            class={classes(
              'absolute inset-x-0 top-full z-20 mt-px rounded-b-sm px-1.5 py-1 text-xs leading-snug whitespace-normal text-[var(--salp-text-inverted)] shadow-md',
              {
                'bg-[var(--salp-danger)]': message().severity === 'error',
                'bg-[var(--salp-warning)]': message().severity === 'warning'
              }
            )}
          >
            {message().text}
          </span>
        )}
      </Show>
    </span>
  )
}

/** Compatibility name for panels migrating to the shared Tree composition. */
export { TreeRow as SidebarTreeRow } from './tree'
export type { TreeRowProps as SidebarTreeRowProps } from './tree'

/** Compatibility name; all section action rendering lives in the shared abstraction. */
export { SectionActions as SidebarActionBar } from './section'

export function SidebarView(props: {
  title: string
  icon: string
  eyebrow?: string
  description?: string
  /** Replaces the icon, e.g. with a project monogram. */
  leading?: JSX.Element
  /** Live context beside the title: counts, chips or sync state. */
  meta?: JSX.Element
  actions?: readonly SidebarAction[]
  headerActions?: JSX.Element
  toolbar?: JSX.Element
  footer?: JSX.Element
  busy?: boolean
  class?: JSX.ClassValue
  children: JSX.Element
}) {
  const toolbar = resolveChildren(() => props.toolbar)
  const footer = resolveChildren(() => props.footer)
  const headerActions = resolveChildren(() => props.headerActions)
  const leading = resolveChildren(() => props.leading)
  const meta = resolveChildren(() => props.meta)
  const content = resolveChildren(() => props.children)
  return (
    <section
      class={classes(
        'salp-sidebar-view relative flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--salp-surface)] text-ui',
        HOVER_SCOPE_CLASS,
        props.class
      )}
      aria-label={props.title}
    >
      {/* A context header: what this view is about right now (project, branch, results); static eyebrow and description stay for assistive tech. */}
      <header class="relative flex min-h-10 shrink-0 items-center gap-2 border-b border-[var(--salp-divider-color)] ps-3 pe-1.5 py-1.5">
        <span class="grid size-5 shrink-0 place-items-center text-[var(--salp-text-muted)]">
          {leading() ?? <Icon name={props.icon} size={15} />}
        </span>
        <div class="flex min-w-0 flex-1 items-center gap-2">
          <Show when={props.eyebrow}>
            <p class="sr-only">{props.eyebrow}</p>
          </Show>
          <h2 class="min-w-0 shrink truncate text-ui leading-tight font-semibold text-[var(--salp-text-highlighted)]">
            {props.title}
          </h2>
          <Show when={meta()}>
            <div class="flex min-w-0 shrink-[2] items-center gap-1 overflow-hidden text-2xs text-[var(--salp-text-muted)] tabular-nums">
              {meta()}
            </div>
          </Show>
          <Show when={props.description}>
            <p class="sr-only">{props.description}</p>
          </Show>
        </div>
        {/* View actions show while the pointer or focus is anywhere in the view. */}
        <Show when={headerActions() || props.actions?.length}>
          <HoverActions class="gap-2">
            {headerActions()}
            <Show when={props.actions?.length}>
              <SectionActions actions={props.actions ?? []} />
            </Show>
          </HoverActions>
        </Show>
        <Show when={props.busy}>
          <Progress
            label="Working…"
            size="xs"
            class="pointer-events-none absolute! inset-x-0 bottom-0 rounded-none! bg-[color-mix(in_srgb,var(--salp-accent)_20%,transparent)]!"
          />
        </Show>
      </header>
      <Show when={toolbar()}>
        <div class="shrink-0 px-2 py-1.5">{toolbar()}</div>
        <Divider decorative spacing="none" class="shrink-0" />
      </Show>
      <div class="relative flex min-h-0 flex-1 flex-col overflow-hidden">{content()}</div>
      <Show when={footer()}>
        <footer class="shrink-0 border-t border-[var(--salp-divider-color)] px-2 py-1.5">
          {footer()}
        </footer>
      </Show>
    </section>
  )
}

/** A quiet header chip; an optional dot carries identity color (pack type, sync state) without tinting the text.
 * With `onClick` it becomes a jump target, e.g. revealing a pack folder. */
export function SidebarViewChip(props: {
  label: JSX.Element
  color?: string
  icon?: string
  onClick?: () => void
  ariaLabel?: string
  tooltip?: string
}) {
  const body = () => (
    <>
      <Show when={props.color}>
        <span
          aria-hidden="true"
          class="size-1.5 shrink-0 rounded-full"
          style={{ background: props.color }}
        />
      </Show>
      <Show when={props.icon}>
        <Icon name={props.icon!} size={11} />
      </Show>
      {props.label}
    </>
  )
  const chip =
    'inline-flex h-[18px] shrink-0 items-center gap-1 rounded-full border border-[var(--salp-border)] px-1.5 text-3xs font-medium text-[var(--salp-text-toned)]'
  return (
    <Show when={props.onClick} fallback={<span class={chip}>{body()}</span>}>
      <Tooltip
        content={props.tooltip ?? 'Reveal'}
        trigger={attributes => (
          <button
            {...attributes}
            type="button"
            aria-label={props.ariaLabel}
            class={classes(
              chip,
              'cursor-pointer outline-none transition-colors hover:border-[var(--salp-border-accented)] hover:bg-[var(--salp-state-hover)] hover:text-[var(--salp-text-highlighted)] focus-visible:bg-[var(--salp-state-focus)]'
            )}
            onClick={() => props.onClick?.()}
          >
            {body()}
          </button>
        )}
      />
    </Show>
  )
}

export function SidebarSection(props: {
  id: string
  title: string
  icon?: string
  tone?: 'primary' | 'success' | 'warning' | 'error' | 'neutral'
  count?: number | null
  countLabel?: string
  titleExtra?: JSX.Element
  defaultOpen?: boolean
  fit?: boolean
  minHeight?: string
  maxHeight?: string
  defaultWeight?: number
  actions?: readonly SidebarAction[]
  headerActions?: JSX.Element
  actionsAlwaysVisible?: boolean
  class?: JSX.ClassValue
  children: JSX.Element
}) {
  const sections = useSidebarSections()
  const [localOpen, setLocalOpen] = createSignal(untrack(() => props.defaultOpen ?? true))
  let root: HTMLElement | undefined
  const open = () => sections?.isOpen(props.id, props.defaultOpen ?? true) ?? localOpen()
  const content = resolveChildren(() => props.children)
  onSettled(() =>
    sections?.register({
      id: props.id,
      element: () => root ?? null,
      fit: () => props.fit ?? false,
      defaultOpen: () => props.defaultOpen ?? true
    })
  )
  const style = (): JSX.CSSProperties =>
    !open()
      ? { flex: '0 0 auto' }
      : props.fit
        ? {
            flex: '0 1 auto',
            'max-height': props.maxHeight ?? '40%',
            'min-height': props.minHeight
          }
        : {
            flex: `${sections?.weight(props.id, props.defaultWeight ?? 1) ?? props.defaultWeight ?? 1} 1 0px`,
            'min-height': props.minHeight,
            'max-height': props.maxHeight
          }
  return (
    <PanelSection
      ref={element => {
        root = element
      }}
      sectionId={props.id}
      style={style()}
      class={classes('salp-sidebar-section min-h-9 overflow-hidden', props.class)}
      title={props.title}
      icon={props.icon}
      tone={props.tone}
      count={props.count}
      countLabel={props.countLabel}
      extra={props.titleExtra}
      open={open()}
      onOpenChange={value => {
        if (sections) sections.setOpen(props.id, value)
        else setLocalOpen(value)
      }}
      actions={props.actions}
      headerActions={props.headerActions}
      actionsAlwaysVisible={props.actionsAlwaysVisible}
      bodyClass="flex min-h-0 flex-1 flex-col"
      before={
        <Show when={sections?.canResize(props.id, props.defaultOpen ?? true)}>
          <div
            role="separator"
            tabindex={0}
            aria-orientation="horizontal"
            aria-label={`Resize ${props.title}`}
            class="absolute inset-x-0 top-0 z-10 h-1 cursor-row-resize touch-none select-none bg-transparent hover:bg-[color-mix(in_srgb,var(--salp-accent)_40%,transparent)] focus-visible:bg-[var(--salp-accent)] focus-visible:outline-none transition-[background-color,border-color,color,box-shadow,opacity] duration-[var(--salp-motion-fast)] ease-out motion-reduce:transition-none"
            onPointerDown={event => sections?.startResize(props.id, event)}
            onKeyDown={event => {
              if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
              event.preventDefault()
              sections?.resizeBy(
                props.id,
                (event.key === 'ArrowDown' ? 1 : -1) * (event.shiftKey ? 50 : 10)
              )
            }}
          />
        </Show>
      }
    >
      {content()}
    </PanelSection>
  )
}

export function SidebarFilterInput(props: {
  value: string
  onValueChange: (value: string) => void
  placeholder?: string
  label?: string
  loading?: boolean
  disabled?: boolean
  invalid?: boolean
  icon?: string | false
  toggles?: readonly SidebarFilterToggle[]
  onSubmit?: () => void
  onEscape?: () => void
  onArrowDown?: () => void
  inputRef?: (input: HTMLInputElement) => void
}) {
  let input: HTMLInputElement | undefined
  return (
    <Input
      value={props.value}
      onValueChange={props.onValueChange}
      size="sm"
      class="w-full"
      placeholder={props.placeholder ?? 'Filter'}
      ariaLabel={props.label ?? props.placeholder ?? 'Filter'}
      loading={props.loading}
      disabled={props.disabled}
      invalid={props.invalid}
      inputRef={element => {
        input = element
        props.inputRef?.(element)
      }}
      leading={
        <Show when={props.icon !== false}>
          <Icon name={props.icon || 'search'} />
        </Show>
      }
      trailing={
        <ToggleGroup
          ariaLabel={`${props.label ?? props.placeholder ?? 'Filter'} options`}
          density="compact"
        >
          <Show when={props.value && !props.toggles?.length}>
            <ToolbarButton
              icon="x"
              label="Clear filter"
              disabled={props.disabled}
              size="2xs"
              variant="ghost"
              onClick={() => {
                props.onValueChange('')
                input?.focus()
              }}
            />
          </Show>
          <For each={props.toggles ?? []} keyed={toggle => toggle.id}>
            {toggle => (
              <ToolbarToggleButton
                icon={toggle().icon}
                label={toggle().label}
                disabled={props.disabled}
                size="2xs"
                pressed={toggle().active}
                onPressedChange={() => toggle().toggle()}
              />
            )}
          </For>
        </ToggleGroup>
      }
      inputProps={{
        onKeyDown: event => {
          if (event.isComposing) return
          if (event.key === 'Enter') {
            event.preventDefault()
            props.onSubmit?.()
          } else if (event.key === 'ArrowDown') {
            event.preventDefault()
            props.onArrowDown?.()
          } else if (event.key === 'Escape') {
            if (props.value) {
              event.stopPropagation()
              props.onValueChange('')
            }
            props.onEscape?.()
          }
        }
      }}
    />
  )
}

export function SidebarEmptyState(props: Omit<EmptyProps, 'variant'>) {
  return <Empty {...props} variant="sidebar" />
}
