import { createMemo, createSignal, For, Show } from 'solid-js'
import { AgentToolPath, AgentToolRow, Button, Icon, TooltipArea, classes } from '@salplabs/ui'
import type { ToolResultImage } from '@salplabs/agent-host/toolResults'
import {
  activityLine,
  changeIcon,
  commandLabel,
  exploreLabel,
  type OutcomePart
} from '../threads/outcomes'
import { AgentMarkdown } from './AgentMarkdown'

/** A row of work. */
export type Outcome = Extract<OutcomePart, { raw: unknown }>
export const asOutcome = (part: OutcomePart): Outcome | null => ('raw' in part ? part : null)

const CHECK_LABELS = { lint: 'Diagnostics', build: 'Build', verify: 'Verification' } as const

const DIAGNOSTICS = {
  clean: { icon: 'check', label: 'No diagnostics' },
  issues: { icon: 'circle-alert', label: 'Diagnostics reported issues' },
  pending: { icon: 'info', label: 'Diagnostics pending' }
} as const

/** Pixel art stays crisp when it is drawn larger than its source. */
export function crispWhenSmall(event: Event & { currentTarget: HTMLImageElement }) {
  if (event.currentTarget.naturalWidth <= 512)
    event.currentTarget.style.imageRendering = 'pixelated'
}

/** What the agent looked at or produced: small inline previews, one expanded below on click. */
function AgentToolImages(props: { images: ToolResultImage[]; label: string }) {
  const [expanded, setExpanded] = createSignal<number | null>(null)
  const source = (image: ToolResultImage) => `data:${image.mimeType};base64,${image.data}`
  const toggle = (index: number) => setExpanded(expanded() === index ? null : index)
  return (
    <div data-agent-images class="ms-5 space-y-1.5 pb-1">
      <div class="flex flex-wrap gap-1.5">
        <For each={props.images}>
          {(image, index) => (
            <button
              type="button"
              class={classes(
                'overflow-hidden rounded-lg border bg-[var(--salp-surface-muted)]',
                expanded() === index()
                  ? 'border-[var(--salp-accent)]'
                  : 'border-[var(--salp-border)]'
              )}
              aria-label={`${expanded() === index() ? 'Collapse' : 'Expand'} ${props.label}${props.images.length > 1 ? ` image ${index() + 1}` : ''}`}
              aria-expanded={expanded() === index() ? 'true' : 'false'}
              onClick={() => toggle(index())}
            >
              <img
                src={source(image)}
                alt=""
                class="block h-14 max-w-24 object-contain"
                onLoad={crispWhenSmall}
              />
            </button>
          )}
        </For>
      </div>
      <Show when={expanded() !== null ? props.images[expanded()!] : null}>
        {image => (
          <button
            type="button"
            class="block w-full overflow-hidden rounded-xl border border-[var(--salp-border)] bg-[var(--salp-surface-muted)]"
            aria-label={`Collapse ${props.label}`}
            onClick={() => setExpanded(null)}
          >
            <img
              data-agent-image-expanded
              src={source(image())}
              alt={props.label}
              class="mx-auto block max-h-[32rem] w-full object-contain"
              onLoad={crispWhenSmall}
            />
          </button>
        )}
      </Show>
    </div>
  )
}

const Output = (props: { text: string }) => (
  <pre class="max-h-64 overflow-auto rounded-lg bg-[var(--salp-surface-muted)] p-2 font-mono text-2xs whitespace-pre-wrap">
    {props.text}
  </pre>
)

const failedPart = (part: Outcome) =>
  part.status === 'error' || ('failed' in part && part.failed > 0)

export function AgentOutcome(props: { part: Outcome; onOpen(path: string): void }) {
  const [open, setOpen] = createSignal(false)
  const failed = () => failedPart(props.part)
  const label = createMemo(() => {
    const part = props.part
    if (part.type === 'explore') return exploreLabel(part)
    if (part.type === 'command') return commandLabel(part)
    if (part.type === 'check')
      return `${CHECK_LABELS[part.kind]} · ${part.summary}${part.raw.length > 1 ? ` · checked ${part.raw.length} times` : ''}`
    if (part.type === 'change' && part.action !== 'feature')
      return part.path?.split('/').pop() ?? part.title
    return part.title
  })
  const icon = () => {
    const part = props.part
    if (part.status === 'running') return 'loader-circle'
    if (part.type === 'explore') return 'telescope'
    // AgentToolRow supplies the success and failure icons from the tone.
    if (part.type === 'check') return tone() === 'default' ? 'info' : undefined
    if (part.type === 'command') return 'square-terminal'
    if (part.type === 'agent') return 'bot'
    if (part.type === 'action') return part.icon
    return changeIcon(part)
  }
  const tone = () => {
    if (props.part.status === 'running') return 'running' as const
    if (failed()) return 'danger' as const
    if (props.part.type === 'check' && props.part.ok !== null)
      return props.part.ok ? ('success' as const) : ('danger' as const)
    return 'default' as const
  }
  const images = () =>
    props.part.type === 'action' || props.part.type === 'change' ? props.part.images : []
  const path = () =>
    ((props.part.type === 'change' && props.part.action !== 'deleted') ||
      props.part.type === 'action') &&
    props.part.path
      ? props.part.path
      : null
  const is = <T extends Outcome['type']>(type: T) =>
    props.part.type === type ? (props.part as Extract<Outcome, { type: T }>) : null
  const commands = () => {
    const part = is('command')
    return part && part.commands.length > 1 ? part.commands : null
  }
  const exploreDetail = () => {
    const part = is('explore')
    return part && part.files.length + part.searches.length + part.references.length ? part : null
  }
  /** The latest check says it all; other rows show every call. */
  const rawText = () =>
    commands() || props.part.type === 'explore' || props.part.type === 'agent'
      ? ''
      : (props.part.type === 'check' ? props.part.raw.slice(-1) : props.part.raw)
          .map(raw => raw.text)
          .join('\n\n')
          .trim()
  const agent = () => is('agent')
  const expandable = () =>
    !!exploreDetail() || !!commands() || !!rawText() || !!(agent()?.steps.length || agent()?.report)
  /** What a subagent does now, while its row is folded. */
  const doing = () => {
    const part = agent()
    return part?.status === 'running' && !open() ? activityLine(part.steps) : null
  }
  return (
    <div data-outcome={props.part.type} class="flex min-w-0 flex-col">
      <AgentToolRow
        label={label()}
        icon={icon()}
        tone={tone()}
        busy={props.part.status === 'running'}
        open={open()}
        onOpenChange={setOpen}
        expandable={expandable()}
        meta={
          <>
            <Show when={doing()}>{step => <span class="truncate text-2xs">{step()}</span>}</Show>
            <Show when={agent()?.steps.length}>
              {count => (
                <span class="shrink-0 text-2xs tabular-nums">
                  {`${count()} step${count() === 1 ? '' : 's'}`}
                </span>
              )}
            </Show>
            <Show when={props.part.type === 'change' && props.part.writing?.lines}>
              {lines => <span class="text-2xs tabular-nums">{`${lines()} lines`}</span>}
            </Show>
            <Show when={path()}>
              {value => <AgentToolPath path={value()} onClick={() => props.onOpen(value())} />}
            </Show>
            <Show when={props.part.type === 'change' && props.part.diagnostics}>
              {verdict => (
                <TooltipArea content={DIAGNOSTICS[verdict()].label}>
                  <Icon name={DIAGNOSTICS[verdict()].icon} size={12} />
                </TooltipArea>
              )}
            </Show>
          </>
        }
      >
        <Show when={exploreDetail()}>
          {part => (
            <div class="flex flex-wrap gap-1">
              <For each={part().files}>
                {file => (
                  <Button size="xs" variant="soft" onClick={() => props.onOpen(file)}>
                    {file}
                  </Button>
                )}
              </For>
              <For each={[...part().searches, ...part().references]}>
                {query => (
                  <span class="max-w-full truncate rounded border border-[var(--salp-border)] px-1.5">
                    {query}
                  </span>
                )}
              </For>
            </div>
          )}
        </Show>
        <Show when={commands()}>
          {list => (
            <div class="flex min-w-0 flex-col">
              <For each={list()} keyed={false}>
                {entry => (
                  <AgentToolRow
                    label={<span class="font-mono text-2xs">{entry().command}</span>}
                    icon={
                      entry().status === 'running'
                        ? 'loader-circle'
                        : entry().status === 'error'
                          ? 'circle-x'
                          : 'chevron-right'
                    }
                    tone={
                      entry().status === 'running'
                        ? 'running'
                        : entry().status === 'error'
                          ? 'danger'
                          : 'default'
                    }
                    expandable={!!entry().output.trim()}
                  >
                    <Output text={entry().output} />
                  </AgentToolRow>
                )}
              </For>
            </div>
          )}
        </Show>
        <Show when={agent()}>
          {part => (
            <>
              <For each={part().steps} keyed={false}>
                {step => (
                  <Show when={asOutcome(step())}>
                    {outcome => <AgentOutcome part={outcome()} onOpen={props.onOpen} />}
                  </Show>
                )}
              </For>
              <Show when={part().report}>
                {report => <AgentMarkdown text={report()} onOpen={props.onOpen} />}
              </Show>
            </>
          )}
        </Show>
        <Show when={rawText()}>
          <Output text={rawText()} />
        </Show>
      </AgentToolRow>
      <Show
        when={props.part.type === 'change' && props.part.writing?.lines ? props.part.writing : null}
      >
        {writing => (
          <pre
            data-agent-writing
            aria-hidden="true"
            class="ms-5 max-h-40 overflow-hidden rounded-lg bg-[var(--salp-surface-muted)] px-2.5 py-2 font-mono text-2xs leading-4 text-[var(--salp-text-muted)] [mask-image:linear-gradient(to_top,black_70%,transparent)]"
          >
            {writing().tail}
          </pre>
        )}
      </Show>
      <Show when={images().length}>
        <AgentToolImages images={images()} label={label()} />
      </Show>
    </div>
  )
}
