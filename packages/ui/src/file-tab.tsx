import { children, omit, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { STATUS_TONES, type AgentStatusTone } from './status-tone'
import { Badge, Icon, Spinner } from './primitives'
import { TabAction, TabLabel, TabStatus, TabTrigger, type TabTriggerProps } from './tabs'
import { tabStyles } from './tabs.styles'
import { classes } from './classes'

export type FileTabProps = Omit<TabTriggerProps, 'children' | 'as'> & {
  label: string
  /** Editor kind for non-text editors ("Visual", "Flow"); a quiet tag after the file name so names lead. */
  kind?: string
  icon?: string
  backIcon?: string
  color?: string
  preview?: boolean
  dirty?: boolean
  saving?: boolean
  /** Something in the tab to know about without opening it: a dot on its icon, or a spinner. */
  status?: { label: string; tone: AgentStatusTone; busy?: boolean } | null
  collapsed?: boolean
  count?: number
  onExpand?: () => void
  onClose?: () => void
  closeLabel?: string
  expandLabel?: string
  closeVisibility?: 'hover' | 'always'
  /** Wraps the resolved icon, for example in an owned menu trigger. */
  renderLeading?: (content: JSX.Element) => JSX.Element
}

function FileTabIcon(
  props: Pick<FileTabProps, 'icon' | 'backIcon' | 'saving' | 'color' | 'status'>
) {
  return (
    <span class="relative flex size-5 shrink-0 items-center justify-center" aria-hidden="true">
      <Show when={props.backIcon}>
        <Icon
          name={props.backIcon!}
          size={14}
          class="absolute translate-x-1 -translate-y-[3px] opacity-45"
          data-file-tab-icon="retained"
        />
      </Show>
      <span
        class={classes('relative flex size-4 items-center justify-center', {
          '-translate-x-px translate-y-0.5 [filter:drop-shadow(0_1px_0_var(--salp-surface))_drop-shadow(-1px_0_0_var(--salp-surface))_drop-shadow(1px_0_0_var(--salp-surface))]':
            !!props.backIcon
        })}
        data-file-tab-icon="active"
      >
        <Show
          when={props.saving || props.status?.busy}
          fallback={<Icon name={props.icon ?? 'file'} size={16} style={{ color: props.color }} />}
        >
          <Spinner size="xs" />
        </Show>
      </span>
      <Show when={!props.status?.busy && props.status}>
        {status => (
          <span
            class={classes(
              'absolute end-0 top-0 size-2 rounded-full shadow-[0_0_0_2px_var(--salp-surface)]',
              STATUS_TONES[status().tone]
            )}
            data-file-tab-status
          />
        )}
      </Show>
    </span>
  )
}

function FileTabContents(props: FileTabProps) {
  const leading = children(() => {
    const content = (
      <FileTabIcon
        icon={props.icon}
        backIcon={props.backIcon}
        saving={props.saving}
        color={props.color}
        status={props.status}
      />
    )
    return props.renderLeading ? props.renderLeading(content) : content
  })
  /** Closing shows on hover, over the end of the label, so the name has the room until then. */
  const floating = () => !props.dirty && (props.closeVisibility ?? 'hover') === 'hover'
  return (
    <>
      {leading()}
      <Show when={props.collapsed && (props.count ?? 0) > 1 && props.onExpand}>
        <TabAction
          icon="chevron-right"
          label={props.expandLabel ?? `Expand tab group ${props.label}`}
          tooltip="Expand"
          class="size-4! min-h-4!"
          onClick={() => props.onExpand?.()}
        />
      </Show>
      <TabLabel preview={props.preview} fade={floating()} class={tabStyles.stripLabel}>
        {props.label}
      </TabLabel>
      <Show when={props.status}>{status => <span class="sr-only">{status().label}</span>}</Show>
      <Show when={props.kind}>
        <span
          class="-ms-0.5 shrink-0 text-3xs font-medium text-[var(--salp-text-dimmed)]"
          data-file-tab-kind
        >
          {props.kind}
        </span>
      </Show>
      <Show when={props.collapsed && (props.count ?? 0) > 1}>
        <Badge
          label={props.count}
          variant="soft"
          size="xs"
          class="border-0 bg-transparent! px-0.5! font-normal text-[var(--salp-text-dimmed)]!"
        />
      </Show>
      <span
        class={classes(
          'inline-flex size-5 shrink-0 items-center justify-center',
          floating() ? 'absolute end-1' : 'relative'
        )}
        data-tab-close-slot
      >
        <TabStatus
          dirty={props.dirty && !props.saving}
          label={`${props.label} has unsaved changes`}
          class="absolute inset-0 text-[var(--salp-warning)]"
        />
        <Show when={props.onClose}>
          <TabAction
            icon="x"
            label={props.closeLabel ?? `Close ${props.label}`}
            tooltip="Close"
            class={classes(
              'absolute inset-0',
              (props.closeVisibility ?? 'hover') === 'hover' && tabStyles.revealAction
            )}
            onClick={() => props.onClose?.()}
          />
        </Show>
      </span>
    </>
  )
}

/** File presentation and actions; selection, document state and drag behavior remain controlled. */
export function FileTab(props: FileTabProps) {
  const rest = omit(
    props,
    'label',
    'kind',
    'icon',
    'backIcon',
    'color',
    'preview',
    'dirty',
    'saving',
    'status',
    'collapsed',
    'count',
    'onExpand',
    'onClose',
    'closeLabel',
    'expandLabel',
    'closeVisibility',
    'renderLeading',
    'class'
  )
  return (
    <TabTrigger
      {...rest}
      class={classes(
        'salp-file-tab [&.salp-file-tab--group-drop]:bg-[var(--salp-state-focus)]! [&.salp-file-tab--group-drop]:shadow-[var(--salp-shadow-raised)]',
        props.class
      )}
    >
      <FileTabContents {...props} />
    </TabTrigger>
  )
}
