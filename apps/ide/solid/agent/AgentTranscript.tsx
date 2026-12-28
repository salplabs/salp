import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from 'solid-js'
import {
  AgentMessage,
  AgentPrompt,
  AgentToolRow,
  AgentTranscriptFrame,
  AgentTurn,
  Button,
  createCopyFeedback,
  Icon,
  LogViewport,
  ToolbarButton,
  classes
} from '@salpland/ui'
import {
  foldWork,
  formatElapsed,
  visibleParts,
  workSummary,
  type OutcomePart
} from '../../app/workbench/agent/outcomes'
import { AgentActivity } from './AgentActivity'
import { AgentMarkdown } from './AgentMarkdown'
import { AgentOutcome, asOutcome } from './AgentOutcome'
import { quoted } from '../../app/workbench/agent/references'
import { formatDeadline } from '../../app/workbench/agent/threadStatus'
import { AgentTurnFiles } from './AgentTurnFiles'
import type { AgentMessageView, AgentThreadView } from './contracts'
import { useAgentUi } from './AgentContext'

type Part<T extends OutcomePart['type']> = Extract<OutcomePart, { type: T }>
/** Prompts longer than this start folded. */
const LONG_PROMPT = 900
const LONG_PROMPT_LINES = 14

/** How many things a thread shows, to say what arrived while the reader looked elsewhere. */
const itemCount = (thread: AgentThreadView) =>
  thread.messages.reduce((sum, message) => sum + message.parts.length, 0)

/** A selected passage of a reply, and where to offer something for it. */
type Passage = { text: string; top: number; left: number }

export function AgentTranscript(props: {
  thread: AgentThreadView
  /** Answer below a passage. */
  onQuote(text: string): void
}) {
  const ui = useAgentUi()
  let frame: HTMLDivElement | undefined
  const [passage, setPassage] = createSignal<Passage | null>(null)
  const readSelection = () => {
    const selection = getSelection()
    const text = selection?.toString().trim()
    const reply = (node: Node | null) =>
      (node instanceof Element ? node : node?.parentElement)?.closest('[data-agent-reply]')
    const inside = reply(selection?.anchorNode ?? null)
    if (!frame || !selection?.rangeCount || !text || !inside || !frame.contains(inside))
      return setPassage(null)
    const box = selection.getRangeAt(0).getBoundingClientRect()
    const around = frame.getBoundingClientRect()
    setPassage({
      text,
      top: Math.max(4, box.top - around.top - 34),
      left: Math.min(Math.max(90, box.left - around.left + box.width / 2), around.width - 90)
    })
  }
  onSettled(() => {
    // A collapsed selection takes the offer away; a new one is offered once it is finished.
    const collapsed = () => {
      if (!getSelection()?.toString().trim()) setPassage(null)
    }
    document.addEventListener('selectionchange', collapsed)
    return () => document.removeEventListener('selectionchange', collapsed)
  })
  const usePassage = (run: (text: string) => void) => {
    const text = passage()?.text
    getSelection()?.removeAllRanges()
    setPassage(null)
    if (text) run(text)
  }
  let viewport: HTMLElement | undefined
  /** Items when the reader scrolled away; null while the end is in view. */
  const [leftAt, setLeftAt] = createSignal<number | null>(null)
  const fresh = () => (leftAt() === null ? 0 : Math.max(0, itemCount(props.thread) - leftAt()!))
  const toEnd = () =>
    viewport?.scrollTo({
      top: viewport.scrollHeight,
      behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'
    })
  // The turn sent from here gets the whole view, so its prompt moves to the top and the reply
  // grows below it instead of pushing everything up line by line.
  const lastPrompt = () => props.thread.messages.findLast(message => message.role === 'user')?.id
  const [sent, setSent] = createSignal<string | null>(null)
  let known = untrack(lastPrompt)
  createEffect(lastPrompt, id => {
    if (!id || id === known) return
    known = id
    setSent(id)
    requestAnimationFrame(() => viewport?.scrollTo({ top: viewport.scrollHeight }))
  })
  return (
    <div
      ref={element => {
        frame = element
      }}
      class="relative flex min-h-0 flex-1 flex-col"
      onPointerUp={() => requestAnimationFrame(readSelection)}
      onKeyUp={event => {
        if (event.shiftKey || event.key === 'Shift') readSelection()
      }}
    >
      <Show when={passage()}>
        {at => (
          <div
            class="absolute z-20 flex -translate-x-1/2 gap-0.5 rounded-lg border border-[var(--salp-border)] bg-[var(--salp-surface-elevated)] p-0.5 shadow-[var(--salp-shadow-raised)]"
            style={{ top: `${at().top}px`, left: `${at().left}px` }}
            // Pressing a button must not clear the selection it is about.
            onPointerDown={event => event.preventDefault()}
            onPointerUp={event => event.stopPropagation()}
          >
            <Button
              size="xs"
              variant="ghost"
              icon="quote"
              onClick={() => usePassage(props.onQuote)}
            >
              Quote
            </Button>
            <Show when={!props.thread.side}>
              <Button
                size="xs"
                variant="ghost"
                icon="message-circle"
                onClick={() =>
                  usePassage(text =>
                    ui.run({ type: 'side', thread: props.thread.id, draft: quoted(text) })
                  )
                }
              >
                Side chat
              </Button>
            </Show>
          </div>
        )}
      </Show>
      <LogViewport
        ariaLabel="Agent transcript"
        aria-live="off"
        class="min-h-0 flex-1 px-4 py-6 [container-type:size]"
        follow
        viewportRef={element => {
          viewport = element
        }}
        onPinnedChange={pinned => setLeftAt(pinned ? null : itemCount(untrack(() => props.thread)))}
        onScroll={() => setPassage(null)}
      >
        <AgentTranscriptTurns thread={props.thread} anchor={sent()} />
      </LogViewport>
      <Show when={leftAt() !== null}>
        <div class="pointer-events-none absolute inset-x-0 bottom-3 z-10 flex justify-center">
          <Button
            size="xs"
            variant="outline"
            icon="arrow-down"
            class="pointer-events-auto rounded-full! bg-[var(--salp-surface-elevated)]! shadow-[var(--salp-shadow-raised)] motion-safe:animate-[salp-rise-in_var(--salp-motion-slow)_var(--salp-ease-out)]"
            onClick={toEnd}
          >
            {fresh() ? `Scroll to end · ${fresh()} new` : 'Scroll to end'}
          </Button>
        </div>
      </Show>
    </div>
  )
}

/** Every turn of a thread; hosts choose the scroller (thread tab or the summon panel). */
export function AgentTranscriptTurns(props: {
  thread: AgentThreadView
  /** The prompt whose turn fills the view. */
  anchor?: string | null
  class?: string
}) {
  /** One copy outcome for the transcript, shown on the message last copied. */
  const feedback = createCopyFeedback()
  const [copiedId, setCopiedId] = createSignal<string | null>(null)
  const copy = {
    shows: (id: string) => copiedId() === id && feedback.outcome() !== null,
    icon: feedback.icon,
    label: () => feedback.label({ idle: 'Copy' }),
    run(id: string, text: string) {
      setCopiedId(id)
      void feedback.copy(text)
    }
  }
  /** A prompt with its reply; a thread may start with a reply. */
  const turns = createMemo(() => {
    const turns: { id: string; messages: AgentMessageView[] }[] = []
    for (const message of props.thread.messages) {
      if (message.role === 'user' || !turns.length)
        turns.push({ id: message.id, messages: [message] })
      else turns.at(-1)!.messages.push(message)
    }
    return turns
  })
  const last = () => props.thread.messages.at(-1)?.id
  return (
    <AgentTranscriptFrame class={props.class}>
      <For each={turns()} keyed={turn => turn.id}>
        {(turn, index) => (
          <div
            class={classes(
              'space-y-6',
              props.anchor === turn().id &&
                index() === turns().length - 1 &&
                'min-h-[calc(100cqh-1.5rem)]'
            )}
          >
            <For each={turn().messages} keyed={message => message.id}>
              {message => (
                <AgentMessage role={message().role}>
                  <Show
                    when={message().role === 'user'}
                    fallback={
                      <Reply
                        thread={props.thread}
                        message={message()}
                        live={!!props.thread.run && message().id === last()}
                        last={message().id === last()}
                        copy={copy}
                      />
                    }
                  >
                    <Prompt thread={props.thread} message={message()} />
                  </Show>
                </AgentMessage>
              )}
            </For>
            <Show when={props.thread.run && index() === turns().length - 1}>
              <AgentActivity thread={props.thread} />
            </Show>
          </div>
        )}
      </For>
      <feedback.Status />
    </AgentTranscriptFrame>
  )
}

const textOf = (message: AgentMessageView, separator: string) =>
  message.parts.flatMap(part => (part.type === 'text' ? [part.text] : [])).join(separator)

function Prompt(props: { thread: AgentThreadView; message: AgentMessageView }) {
  const ui = useAgentUi()
  const [open, setOpen] = createSignal(false)
  const text = () => textOf(props.message, '')
  const long = () => text().length > LONG_PROMPT || text().split('\n').length > LONG_PROMPT_LINES
  const rewind = (files: boolean) =>
    ui.run({ type: 'rewind', thread: props.thread.id, message: props.message.id, files })
  return (
    <div class="salp-hover-scope flex min-w-0 max-w-[80%] flex-col items-end gap-1">
      <AgentPrompt
        class={
          long() && !open()
            ? 'max-h-44 overflow-hidden [mask-image:linear-gradient(to_bottom,black_60%,transparent)]'
            : undefined
        }
      >
        {text()}
      </AgentPrompt>
      <div class="flex items-center gap-0.5">
        <Show when={long()}>
          <Button size="xs" variant="link" onClick={() => setOpen(!open())}>
            {open() ? 'Show less' : 'Show full message'}
          </Button>
        </Show>
        <Show when={!props.thread.run}>
          <div class="salp-hover-actions flex gap-0.5">
            <ToolbarButton
              size="xs"
              icon="pencil"
              label="Edit from here"
              tooltip="Edit message"
              onClick={() => rewind(false)}
            />
            <ToolbarButton
              size="xs"
              icon="history"
              label="Edit from here and restore files"
              tooltip="Edit, restore files"
              onClick={() => rewind(true)}
            />
          </div>
        </Show>
      </div>
    </div>
  )
}

type Copy = {
  shows(id: string): boolean
  icon(): string
  label(): string
  run(id: string, text: string): void
}

function Reply(props: {
  thread: AgentThreadView
  message: AgentMessageView
  /** Its turn is running. */
  live: boolean
  last: boolean
  copy: Copy
}) {
  const ui = useAgentUi()
  const [unfolded, setUnfolded] = createSignal(false)
  // A finished turn folds behind one row; what it did stays one click away.
  const folded = createMemo(() => (props.live ? null : foldWork(props.message.parts)))
  const text = () => {
    const parts = folded()?.answer ?? props.message.parts
    return textOf({ ...props.message, parts: [...parts] }, '\n\n')
  }
  const label = () => {
    const took = props.message.elapsed
    const summary = workSummary(folded()?.work ?? [])
    return [took === null ? 'Worked' : `Worked for ${formatElapsed(took)}`, summary]
      .filter(Boolean)
      .join(' · ')
  }
  const parts = (list: () => readonly OutcomePart[]) => (
    <Parts thread={props.thread} parts={list()} live={props.live} last={props.last} />
  )
  const shown = (list: readonly OutcomePart[]) => visibleParts(list, ui.state.activity, props.live)
  return (
    <AgentTurn
      data-agent-reply
      actions={
        props.live ? undefined : (
          <>
            <Show when={text()}>
              <ToolbarButton
                size="xs"
                icon={props.copy.shows(props.message.id) ? props.copy.icon() : 'copy'}
                label={props.copy.shows(props.message.id) ? props.copy.label() : 'Copy'}
                onClick={() => props.copy.run(props.message.id, text())}
              />
            </Show>
            <Show when={!props.thread.side}>
              <ToolbarButton
                size="xs"
                icon="git-fork"
                label="Fork from here"
                tooltip="Fork"
                onClick={() =>
                  ui.run({ type: 'fork', thread: props.thread.id, message: props.message.id })
                }
              />
            </Show>
            <Show when={props.last}>
              <ToolbarButton
                size="xs"
                icon="rotate-ccw"
                label="Try again"
                onClick={() => ui.run({ type: 'retry', thread: props.thread.id })}
              />
            </Show>
          </>
        )
      }
    >
      <Show when={folded()} fallback={parts(() => shown(props.message.parts))}>
        {fold => (
          <>
            <Show when={ui.state.activity !== 'zen'}>
              <AgentToolRow
                data-agent-work
                icon={unfolded() ? 'chevron-down' : 'chevron-right'}
                label={label()}
                expandable
                open={unfolded()}
                onOpenChange={setUnfolded}
              >
                <div class="flex flex-col gap-2 [&>[data-outcome]+[data-outcome]]:-mt-2">
                  {parts(() => fold().work)}
                </div>
              </AgentToolRow>
            </Show>
            {parts(() => shown(fold().answer))}
          </>
        )}
      </Show>
    </AgentTurn>
  )
}

function Parts(props: {
  thread: AgentThreadView
  parts: readonly OutcomePart[]
  live: boolean
  last: boolean
}) {
  const ui = useAgentUi()
  const open = (path: string) => ui.run({ type: 'openFile', path })
  return (
    <For each={props.parts} keyed={false}>
      {part => {
        const is = <T extends OutcomePart['type']>(...types: T[]) =>
          (types as string[]).includes(part().type) ? (part() as Part<T>) : null
        return (
          <>
            <Show when={is('reasoning')}>
              {reasoning => (
                <div data-outcome="reasoning">
                  <AgentToolRow
                    icon="brain"
                    label={props.live && reasoning().active ? 'Thinking' : 'Thought'}
                    expandable={!!reasoning().text.trim()}
                  >
                    <AgentMarkdown text={reasoning().text} onOpen={open} />
                  </AgentToolRow>
                </div>
              )}
            </Show>
            <Show when={is('text')}>
              {text => <AgentMarkdown text={text().text} onOpen={open} />}
            </Show>
            <Show when={asOutcome(part())}>
              {outcome => <AgentOutcome part={outcome()} onOpen={open} />}
            </Show>
            <Show when={is('status', 'error')}>
              {text => (
                <p
                  role={text().type === 'error' ? 'alert' : undefined}
                  class={classes(
                    'flex min-w-0 items-start gap-1.5 text-xs leading-5 whitespace-pre-wrap',
                    text().type === 'error'
                      ? 'text-[var(--salp-danger)]'
                      : 'text-[var(--salp-text-muted)]'
                  )}
                >
                  <Icon
                    name={text().type === 'error' ? 'circle-alert' : 'info'}
                    size={13}
                    class="mt-1 shrink-0"
                  />
                  <span class="min-w-0">{text().text}</span>
                </p>
              )}
            </Show>
            <Show when={props.last && !props.live && is('error')?.limit}>
              {limit => <LimitActions thread={props.thread} resetsAt={limit().resetsAt} />}
            </Show>
            <Show when={is('files')}>
              {files => <AgentTurnFiles thread={props.thread} files={files().changes} />}
            </Show>
          </>
        )
      }}
    </For>
  )
}

/** Go on by itself once the plan's limit has reset, or put the thread aside until then. */
function LimitActions(props: { thread: AgentThreadView; resetsAt: number | null }) {
  const ui = useAgentUi()
  return (
    <Show when={props.resetsAt}>
      {at => (
        <div class="flex flex-wrap items-center gap-2 ps-5">
          <Show
            when={props.thread.resumeAt}
            fallback={
              <>
                <Button
                  size="xs"
                  variant="soft"
                  icon="alarm-clock"
                  onClick={() => ui.run({ type: 'resume', thread: props.thread.id })}
                >
                  {`Continue at ${formatDeadline(at())}`}
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  icon="moon"
                  onClick={() => ui.run({ type: 'snooze', thread: props.thread.id, until: at() })}
                >
                  Snooze until then
                </Button>
              </>
            }
          >
            {resume => (
              <>
                <span class="text-xs text-[var(--salp-text-muted)]">
                  {`Continues by itself at ${formatDeadline(resume())}, while Salp is open.`}
                </span>
                <Button
                  size="xs"
                  variant="link"
                  onClick={() => ui.run({ type: 'wake', thread: props.thread.id })}
                >
                  Cancel
                </Button>
              </>
            )}
          </Show>
        </div>
      )}
    </Show>
  )
}
