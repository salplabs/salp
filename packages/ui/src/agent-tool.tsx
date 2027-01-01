import { children, createMemo, createSignal, omit, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Icon } from './icon'
import { agentStyles as s } from './agent.styles'
import { classes } from './classes'
import { applyRest, ownProps } from './rest'

type AgentToolTone = 'default' | 'danger' | 'success' | 'running'

type AgentToolRowProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'children' | 'title'> & {
  label: JSX.Element
  icon?: string
  tone?: AgentToolTone
  busy?: boolean
  open?: boolean
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  /** Override whether the row can expand. Defaults to having detail children. */
  expandable?: boolean
  meta?: JSX.Element
  children?: JSX.Element
}

const TOOL_ROW_PROPS = ownProps(
  'label',
  'icon',
  'tone',
  'busy',
  'open',
  'defaultOpen',
  'onOpenChange',
  'expandable',
  'meta',
  'children',
  'class'
)

/** Compact expandable tool/outcome row used by transcript work. */
export function AgentToolRow(props: AgentToolRowProps) {
  const [localOpen, setLocalOpen] = createSignal(props.defaultOpen ?? false)
  const open = () => props.open ?? localOpen()
  const detail = children(() => props.children)
  const meta = children(() => props.meta)
  const canExpand = createMemo(() => props.expandable ?? detail.toArray().length > 0)
  const tone = () => props.tone ?? (props.busy ? 'running' : 'default')
  const iconName = () =>
    props.icon ??
    (props.busy || tone() === 'running'
      ? 'loader-circle'
      : tone() === 'danger'
        ? 'circle-x'
        : tone() === 'success'
          ? 'circle-check'
          : 'wrench')
  const iconClass = () => [
    s.toolIcon,
    tone() === 'danger' && 'text-[var(--salp-danger)]',
    tone() === 'success' && 'text-[var(--salp-success)]',
    (props.busy || tone() === 'running' || iconName() === 'loader-circle') && s.busyIcon,
    tone() === 'default' && 'text-[var(--salp-text-dimmed)]'
  ]
  const toggle = () => {
    if (!canExpand()) return
    const next = !open()
    if (props.open === undefined) setLocalOpen(next)
    props.onOpenChange?.(next)
  }
  const element = (
    <div
      class={classes(s.tool, props.class)}
      data-state={open() ? 'open' : 'closed'}
      data-tone={tone()}
    >
      <div class={s.toolRow}>
        <button
          type="button"
          class={classes(s.toolTrigger, !canExpand() && 'cursor-default')}
          aria-expanded={canExpand() ? (open() ? 'true' : 'false') : undefined}
          disabled={!canExpand()}
          onClick={toggle}
        >
          <Icon name={iconName()} size={13} class={iconClass()} />
          <span class={s.toolLabel}>{props.label}</span>
        </button>
        <Show when={meta()}>
          <div class={s.toolMeta}>{meta()}</div>
        </Show>
      </div>
      <Show when={canExpand() && open()}>
        <div class={s.toolDetail}>{detail()}</div>
      </Show>
    </div>
  )
  applyRest(element as HTMLDivElement, props, TOOL_ROW_PROPS)
  return element
}

type AgentToolPathProps = Omit<JSX.ButtonHTMLAttributes<HTMLButtonElement>, 'children'> & {
  path: string
}

/** Quiet file link in a tool row's meta slot. */
export function AgentToolPath(props: AgentToolPathProps) {
  const rest = omit(props, 'path', 'class', 'type')
  return (
    <button {...rest} type={props.type ?? 'button'} class={classes(s.toolPath, props.class)}>
      {props.path}
    </button>
  )
}
