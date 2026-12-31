import { children, createMemo, createUniqueId, For, omit, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Icon, Mark } from './primitives'
import { ToolbarButton } from './toolbar'
import { classes } from './classes'
import { applyRest, ownProps } from './rest'

/** Splits text into plain and matched parts for every whitespace-separated query term. */
export function highlightParts(
  text: string,
  query: string | undefined
): { text: string; match: boolean }[] {
  const terms = (query ?? '')
    .toLowerCase()
    .split(/\s+/)
    .filter(term => term && !term.startsWith('@'))
  if (!terms.length || !text) return [{ text, match: false }]
  const lower = text.toLowerCase()
  const marked = new Array<boolean>(text.length).fill(false)
  for (const term of terms) {
    for (
      let index = lower.indexOf(term);
      index >= 0;
      index = lower.indexOf(term, index + term.length)
    )
      marked.fill(true, index, index + term.length)
  }
  const parts: { text: string; match: boolean }[] = []
  for (let index = 0; index < text.length; index++) {
    const last = parts[parts.length - 1]
    if (last && last.match === marked[index]) last.text += text[index]
    else parts.push({ text: text[index]!, match: marked[index]! })
  }
  return parts
}

/** Text with query matches marked; non-string content renders unchanged. */
export function HighlightText(props: { text: string; query?: string }) {
  const parts = createMemo(() => highlightParts(props.text, props.query), { lazy: true })
  return (
    <Show when={props.query?.trim()} fallback={props.text}>
      <For each={parts()}>
        {part => (
          <Show when={part.match} fallback={part.text}>
            <Mark>{part.text}</Mark>
          </Show>
        )}
      </For>
    </Show>
  )
}

export interface SettingsPageHeaderProps {
  title: JSX.Element
  description?: JSX.Element
  icon?: string
  /** Small context above the title, such as the category. */
  eyebrow?: JSX.Element
  actions?: JSX.Element
}

/** A settings page masthead: icon tile, title, explanation and page-wide actions. */
export function SettingsPageHeader(props: SettingsPageHeaderProps) {
  const actions = children(() => props.actions)
  return (
    <header class="salp-settings-page-header mb-6 flex min-w-0 items-start gap-4" data-slot="base">
      <Show when={props.icon}>
        <span
          aria-hidden="true"
          class="grid size-11 shrink-0 place-items-center rounded-2xl border border-[color-mix(in_srgb,var(--salp-accent)_30%,var(--salp-border))] bg-[color-mix(in_srgb,var(--salp-accent)_12%,var(--salp-surface))] text-[var(--salp-accent)] shadow-[var(--salp-shadow-raised)]"
        >
          <Icon name={props.icon!} size={22} />
        </span>
      </Show>
      <div class="min-w-0 flex-1">
        <Show when={props.eyebrow}>
          <p
            class="text-2xs font-medium tracking-wide text-[var(--salp-text-dimmed)] uppercase"
            data-slot="eyebrow"
          >
            {props.eyebrow}
          </p>
        </Show>
        <h2
          class="text-lg leading-7 font-semibold text-[var(--salp-text-highlighted)]"
          data-slot="title"
        >
          {props.title}
        </h2>
        <Show when={props.description}>
          <p
            class="mt-0.5 max-w-prose text-xs leading-5 text-[var(--salp-text-muted)]"
            data-slot="description"
          >
            {props.description}
          </p>
        </Show>
      </div>
      <Show when={actions()}>
        <div class="flex shrink-0 items-center gap-1" data-slot="actions">
          {actions()}
        </div>
      </Show>
    </header>
  )
}

export interface SettingGroupProps extends Omit<JSX.HTMLAttributes<HTMLElement>, 'title'> {
  title?: JSX.Element
  description?: JSX.Element
  icon?: string
  actions?: JSX.Element
}

/** A titled card of setting rows separated by hairlines. */
export function SettingGroup(props: SettingGroupProps) {
  const id = createUniqueId()
  const rest = omit(props, 'title', 'description', 'icon', 'actions', 'class', 'children')
  const actions = children(() => props.actions)
  return (
    <section
      {...rest}
      aria-labelledby={props.title ? `${id}-title` : undefined}
      class={classes('salp-setting-group min-w-0', props.class)}
      data-slot="base"
    >
      <Show when={props.title || actions()}>
        <div class="mb-2 flex min-h-7 min-w-0 items-end gap-2 px-1" data-slot="header">
          <Show when={props.icon}>
            <Icon name={props.icon!} size={14} class="mb-1 text-[var(--salp-text-dimmed)]" />
          </Show>
          <div class="min-w-0 flex-1">
            <h3
              id={`${id}-title`}
              class="text-xs font-semibold text-[var(--salp-text-highlighted)]"
              data-slot="title"
            >
              {props.title}
            </h3>
            <Show when={props.description}>
              <p class="text-2xs leading-4 text-[var(--salp-text-muted)]" data-slot="description">
                {props.description}
              </p>
            </Show>
          </div>
          <Show when={actions()}>
            <div class="flex shrink-0 items-center gap-1" data-slot="actions">
              {actions()}
            </div>
          </Show>
        </div>
      </Show>
      <div
        class="divide-y divide-[var(--salp-divider-color)] overflow-hidden rounded-xl border border-[var(--salp-border)] bg-[var(--salp-surface)]"
        data-slot="rows"
      >
        {props.children}
      </div>
    </section>
  )
}

export interface SettingRowProps extends Omit<JSX.HTMLAttributes<HTMLDivElement>, 'title'> {
  label: string
  description?: string
  /** Associates the visible label with the row's control. */
  controlId?: string
  /** Terms to mark in the label and description. */
  query?: string
  /** The value differs from its default; shows a marker and the reset action. */
  modified?: boolean
  /** Read after the label while modified, such as `changed from 20`. */
  modifiedLabel?: string
  onReset?: () => void
  /** The reset action's accessible name. Defaults to `Reset <label> to default`. */
  resetLabel?: string
  /** The reset action's short hint. Defaults to `Reset`. */
  resetTooltip?: string
  resetIcon?: string
  /** Path shown above the label, for search results gathered from several pages. */
  breadcrumb?: JSX.Element
  /** Short trailing note beside the label, such as a scope. */
  badge?: JSX.Element
  /** An inline problem with the value, read with the row. */
  error?: JSX.Element
  /** Full-width content below the row, such as per-scope overrides. */
  footer?: JSX.Element
  /** `stacked` gives wide controls the full row width below the text. */
  layout?: 'inline' | 'stacked'
  /**
   * `compact` is a tighter row that wraps by its own width, for editors;
   * `nested` is a quieter one inside another row's footer.
   */
  density?: 'default' | 'compact' | 'nested'
  /** Briefly emphasizes a row that navigation just revealed. */
  highlighted?: boolean
  disabled?: boolean
}

const ROW_DENSITY = {
  default: 'gap-x-6 gap-y-3 px-4 py-3.5',
  compact: 'flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2',
  nested: 'flex-wrap items-center gap-x-3 gap-y-1.5 py-0.5 ps-1.5'
}
const LABEL_DENSITY = {
  default: 'text-sm font-medium text-[var(--salp-text-highlighted)]',
  compact: 'truncate text-sm text-[var(--salp-text)]',
  nested: 'truncate text-xs text-[var(--salp-text-muted)]'
}

const SETTING_ROW_PROPS = ownProps(
  'label',
  'description',
  'controlId',
  'query',
  'modified',
  'modifiedLabel',
  'onReset',
  'resetLabel',
  'resetTooltip',
  'resetIcon',
  'breadcrumb',
  'badge',
  'error',
  'footer',
  'layout',
  'density',
  'highlighted',
  'disabled',
  'class',
  'children'
)

/** One preference or value: explanation on the start side, its control on the end side. */
export function SettingRow(props: SettingRowProps) {
  const id = createUniqueId()
  const control = children(() => props.children)
  const breadcrumb = children(() => props.breadcrumb)
  const badge = children(() => props.badge)
  const error = children(() => props.error)
  const footer = children(() => props.footer)
  const stacked = () => props.layout === 'stacked'
  const density = () => props.density ?? 'default'
  const wraps = () => density() !== 'default'
  const describedBy = () =>
    [props.description && `${id}-description`, error() && `${id}-error`]
      .filter(Boolean)
      .join(' ') || undefined
  const labelText = () => (
    <>
      <HighlightText text={props.label} query={props.query} />
      <Show when={props.modified && props.modifiedLabel}>
        <span class="sr-only">{`, ${props.modifiedLabel}`}</span>
      </Show>
    </>
  )
  const element = (
    <div
      role="group"
      aria-labelledby={`${id}-label`}
      aria-describedby={describedBy()}
      data-slot="base"
      data-density={density()}
      data-modified={props.modified ? '' : undefined}
      data-highlighted={props.highlighted ? '' : undefined}
      data-disabled={props.disabled ? '' : undefined}
      class={classes(
        'salp-setting-row salp-hover-scope group/setting relative flex min-w-0 scroll-mt-4 transition-[background-color,box-shadow] duration-[var(--salp-motion-slow)] motion-reduce:transition-none',
        ROW_DENSITY[density()],
        wraps() ? 'flex-row' : stacked() ? 'flex-col' : 'flex-col sm:flex-row sm:items-center',
        footer() && !wraps() && 'flex-wrap',
        'data-highlighted:bg-[color-mix(in_srgb,var(--salp-accent)_9%,transparent)] data-highlighted:shadow-[inset_3px_0_0_var(--salp-accent)] data-disabled:opacity-60',
        props.class
      )}
    >
      <Show when={density() !== 'nested'}>
        <span
          aria-hidden="true"
          class={classes(
            'absolute start-0 w-0.5 rounded-full bg-[var(--salp-accent)] opacity-0 transition-opacity group-data-modified/setting:opacity-100',
            wraps() ? 'inset-y-2' : 'inset-y-3'
          )}
          data-slot="marker"
        />
      </Show>
      <div class={classes('min-w-0 flex-1', wraps() && 'basis-40')} data-slot="text">
        <Show when={breadcrumb()}>
          <div
            class="mb-0.5 flex min-w-0 items-center gap-1 text-3xs text-[var(--salp-text-dimmed)]"
            data-slot="breadcrumb"
          >
            {breadcrumb()}
          </div>
        </Show>
        <div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <Show
            when={props.controlId}
            fallback={
              <span id={`${id}-label`} class={LABEL_DENSITY[density()]} data-slot="label">
                {labelText()}
              </span>
            }
          >
            <label
              id={`${id}-label`}
              for={props.controlId}
              class={LABEL_DENSITY[density()]}
              data-slot="label"
            >
              {labelText()}
            </label>
          </Show>
          {badge()}
          <Show when={props.modified && props.onReset}>
            <ToolbarButton
              size="xs"
              variant="ghost"
              icon={props.resetIcon ?? 'rotate-ccw'}
              label={props.resetLabel ?? `Reset ${props.label} to default`}
              tooltip={props.resetTooltip ?? 'Reset'}
              disabled={props.disabled}
              class="salp-hover-actions"
              onClick={() => props.onReset?.()}
            />
          </Show>
        </div>
        <Show when={props.description}>
          <p
            id={`${id}-description`}
            class={classes(
              'text-xs text-[var(--salp-text-muted)]',
              wraps() ? 'truncate' : 'mt-0.5 max-w-prose leading-5'
            )}
            data-slot="description"
          >
            <HighlightText text={props.description!} query={props.query} />
          </p>
        </Show>
        <Show when={error()}>
          <p id={`${id}-error`} class="mt-0.5 text-xs text-[var(--salp-danger)]" data-slot="error">
            {error()}
          </p>
        </Show>
      </div>
      <Show when={control()}>
        <div
          class={classes(
            'flex min-w-0 items-center',
            wraps() ? 'gap-1' : stacked() ? 'w-full' : 'shrink-0 sm:max-w-[45%] sm:justify-end'
          )}
          data-slot="control"
        >
          {control()}
        </div>
      </Show>
      <Show when={footer()}>
        <div class="min-w-0 basis-full" data-slot="footer">
          {footer()}
        </div>
      </Show>
    </div>
  )
  applyRest(element as HTMLDivElement, props, SETTING_ROW_PROPS)
  return element
}
