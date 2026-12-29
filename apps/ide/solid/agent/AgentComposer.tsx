import { filesFromDrop, fromFile } from '../../app/utils/browserOpenedFiles'
import { hasExternalFiles, salpDrag } from '../../app/workbench/drag'
import { AgentFileIcon } from './AgentFileIcon'
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js'
import {
  AgentComposerFrame,
  AgentComposerToolbar,
  AgentContextChip,
  AgentContextRow,
  Icon,
  TextTriggerMenu,
  Textarea,
  ToolbarButton,
  ToolbarToggleButton,
  TooltipArea
} from '@salpland/ui'
import { createMentionFiles } from '../../app/workbench/agent/context'
import { AgentModelSettings } from './AgentModelSettings'
import { AgentModeMenu } from './AgentModeMenu'
import { useAgentUi } from './AgentContext'
import { AgentAttachmentThumb, isImagePath } from './AgentAttachmentThumb'
import { AgentUsage } from './AgentUsage'
import { referenceLabel } from './referenceLabel'
import { referencedThread, threadReference } from '../../app/workbench/agent/references'

/** Typed after `/` in an otherwise empty prompt. */
type Command = { value: string; label: string; description: string }
const COMMANDS: Command[] = [
  { value: 'check', label: '/check', description: 'Check these changes again' },
  { value: 'test', label: '/test', description: 'Try these changes in Minecraft' },
  { value: 'files', label: '/review', description: 'Review the changed files' },
  { value: 'new', label: '/new', description: 'Start another thread' },
  { value: 'fork', label: '/fork', description: 'Continue in a copy of this thread' },
  { value: 'side', label: '/side', description: 'Ask something beside this thread' },
  { value: 'snooze', label: '/snooze', description: 'Put this thread aside for an hour' },
  { value: 'usage', label: '/usage-limits', description: 'Context and plan limits' }
]
/** They act on changes to review. */
const REVIEW_COMMANDS = ['check', 'test', 'files']
/** They need something to act on, and a thread of their own. */
const THREAD_COMMANDS = ['fork', 'side', 'snooze']
/** Matching threads listed above the files. */
const MENTIONED_THREADS = 3

export function AgentComposer(props: {
  threadId: string | null
  variant: 'bar' | 'pane'
  focusRef?(focus: (() => void) | undefined): void
}) {
  const ui = useAgentUi()
  const [input, setInput] = createSignal<HTMLTextAreaElement>()
  const [dropping, setDropping] = createSignal(false)
  const [dropError, setDropError] = createSignal('')
  const [usage, setUsage] = createSignal(false)
  let mounted = true
  onCleanup(() => {
    mounted = false
  })
  const [frame, setFrame] = createSignal<HTMLDivElement>()
  const mention = (paths: readonly string[]) => {
    ui.run({
      type: 'mentions',
      thread: props.threadId,
      paths: [...new Set([...mentions(), ...paths])]
    })
    input()?.focus({ preventScroll: true })
  }
  createEffect(frame, element =>
    element
      ? salpDrag.bindTarget(element, {
          over: payload => {
            if (payload.kind !== 'explorer') return undefined
            setDropping(true)
            return true
          },
          leave: () => setDropping(false),
          drop: payload => {
            setDropping(false)
            setDropError('')
            if (payload.kind === 'explorer') mention(payload.paths)
          }
        })
      : undefined
  )
  const acceptsDrop = (event: DragEvent) => hasExternalFiles(event.dataTransfer)
  const drop = async (event: DragEvent) => {
    setDropping(false)
    if (!acceptsDrop(event)) return
    event.preventDefault()
    event.stopPropagation()
    setDropError('')
    const owner = ui.state.owner
    const threadId = props.threadId
    try {
      const files = await filesFromDrop(event)
      if (!mounted || owner !== ui.state.owner || threadId !== props.threadId) return
      ui.run({ type: 'attachFiles', thread: threadId, files })
      input()?.focus({ preventScroll: true })
    } catch (error) {
      if (mounted && owner === ui.state.owner && threadId === props.threadId)
        setDropError(error instanceof Error ? error.message : String(error))
    }
  }
  const thread = createMemo(() => ui.state.threads.find(entry => entry.id === props.threadId))
  const draft = () => thread()?.draft ?? ui.state.newDraft
  const setDraft = (value: string) => ui.run({ type: 'draft', thread: props.threadId, value })
  const mentions = () => thread()?.mentions ?? ui.state.newMentions
  const provider = () => thread()?.settings.provider ?? ui.state.defaults.provider
  /** What is sent here goes to the Desk. */
  const desk = () => props.variant === 'bar' && (!thread() || thread()!.desk)
  const connected = () =>
    !ui.state.hostError &&
    ui.state.providers.some(entry => entry.id === provider() && entry.available)
  const connecting = () => !ui.state.hostError && !ui.state.providers.length
  const running = () => !!thread()?.run
  const suggestion = () => (running() ? null : (thread()?.suggestion ?? null))
  /** Position in the thread's earlier prompts while ↑ and ↓ walk through them. */
  let recalled = -1
  const prompts = () =>
    (thread()?.messages ?? [])
      .filter(message => message.role === 'user')
      .map(message => message.parts.map(part => (part.type === 'text' ? part.text : '')).join(''))
      .reverse()
  const recall = (step: 1 | -1) => {
    const next = recalled + step
    if (next >= prompts().length || next < -1) return false
    recalled = next
    setDraft(next < 0 ? '' : prompts()[next]!)
    return true
  }
  /** The user's and the project's skills, read once per composer and project. */
  let skills: Promise<Command[]> | null = null
  let listed: Command[] = []
  const loadSkills = () =>
    (skills ??= ui.commands.listSkills(ui.state.owner).then(found =>
      found.map(({ name, description }) => ({
        value: `skill:${name}`,
        label: `/${name}`,
        description
      }))
    ))
  const commands = async (query: string) => {
    const available = COMMANDS.filter(({ value }) => {
      if (value === 'usage') return props.variant === 'pane'
      if (REVIEW_COMMANDS.includes(value)) return !!thread()?.review
      if (THREAD_COMMANDS.includes(value))
        return !!thread()?.started && !thread()!.side && props.variant === 'pane'
      return true
    })
    listed = [...available, ...(await loadSkills())].filter(command =>
      command.label.toLowerCase().startsWith(`/${query.toLowerCase()}`)
    )
    return listed
  }
  const runCommand = (value: string) => {
    const id = props.threadId
    const review = thread()?.review
    if (value.startsWith('skill:')) {
      setDraft(`/${value.slice(6)} `)
      return
    }
    if (value === 'new') ui.run({ type: 'newThread' })
    if (!id) return
    if (value === 'usage') {
      ui.run({ type: 'refreshLimits' })
      setUsage(true)
    } else if (value === 'fork' || value === 'side') ui.run({ type: value, thread: id })
    else if (value === 'snooze')
      ui.run({ type: 'snooze', thread: id, until: Date.now() + 3_600_000 })
    else if (value === 'test') ui.run({ type: 'test', thread: id })
    else if (value === 'check' && review)
      ui.run({ type: 'review', changeset: review.id, decision: 'recheck' })
    else if (value === 'files' && review) {
      const path = review.groups[0]?.files[0]?.path
      if (path) ui.run({ type: 'openReview', thread: id, path })
    }
  }
  const paste = (event: ClipboardEvent) => {
    const images = [...(event.clipboardData?.files ?? [])].filter(file =>
      file.type.startsWith('image/')
    )
    // Office apps add a picture to copied text; a copied file adds its name to the picture.
    const text = event.clipboardData?.getData('text/plain').trim()
    if (!images.length || (text && !images.some(file => text.includes(file.name)))) return
    event.preventDefault()
    ui.run({ type: 'attachFiles', thread: props.threadId, files: images.map(fromFile) })
  }
  const hasContext = () =>
    (ui.state.includeActiveFile && !!ui.state.activeFileName) ||
    !!ui.state.selection ||
    mentions().length > 0
  const files = createMentionFiles(signal => ui.commands.listFiles(ui.state.owner, signal))
  const loadMentions = async (query: string) => {
    const wanted = query.toLowerCase()
    const threads = ui.state.threads
      .filter(
        entry =>
          entry.id !== props.threadId &&
          !entry.desk &&
          (entry.started || entry.job) &&
          entry.title.toLowerCase().includes(wanted)
      )
      .slice(0, MENTIONED_THREADS)
      .map(entry => ({ value: threadReference(entry.id), label: entry.title }))
    const paths = (await files.load(query)).map(path => ({ value: path, label: path }))
    return [...threads, ...paths]
  }
  createEffect(
    createMemo(() => [ui.state.owner, props.threadId] as const, {
      equals: (before, next) => before.every((value, index) => value === next[index])
    }),
    () => {
      files.forget()
      skills = null
    }
  )
  const attach = (path: string) => {
    if (!mentions().includes(path))
      ui.run({ type: 'mentions', thread: props.threadId, paths: [...mentions(), path] })
  }
  const submit = (now = false) => {
    recalled = -1
    const text = input()?.value ?? draft()
    if (connected() && text.trim())
      ui.run(
        desk()
          ? { type: 'summon', text }
          : { type: 'send', thread: props.threadId!, text, ...(now ? { now } : {}) }
      )
  }
  const keydown = (event: KeyboardEvent) => {
    // The file suggestions take Enter and Tab while they show.
    if (event.isComposing || event.defaultPrevented) return
    const empty = !draft()
    const take = () => event.preventDefault()
    if (event.key === 'Enter' && !event.shiftKey) {
      take()
      submit(running() && (event.metaKey || event.ctrlKey))
    } else if (event.key === 'Escape' && running() && props.variant === 'pane') {
      take()
      ui.run({ type: 'stop', thread: props.threadId! })
    } else if (event.key === 'ArrowUp' && (empty || recalled >= 0)) {
      if (recall(1)) take()
    } else if (event.key === 'ArrowDown' && recalled >= 0) {
      if (recall(-1)) take()
    } else if ((event.key === 'Tab' || event.key === 'ArrowRight') && empty && suggestion()) {
      if (event.shiftKey) return
      take()
      ui.run({ type: 'suggestion', thread: props.threadId! })
    }
  }
  createEffect(
    () => props.focusRef,
    register => {
      register?.(() => input()?.focus({ preventScroll: true }))
      return () => register?.(undefined)
    }
  )
  return (
    <AgentComposerFrame
      ref={setFrame}
      data-agent-composer={props.variant}
      data-salp-drop-zone="composer"
      data-drop-active={dropping() ? '' : undefined}
      class={dropping() ? 'ring-2 ring-[var(--salp-accent)]' : undefined}
      onDragOver={event => {
        if (!acceptsDrop(event)) return
        event.preventDefault()
        event.stopPropagation()
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
        setDropping(true)
      }}
      onDragLeave={event => {
        if (
          !(event.relatedTarget instanceof Node) ||
          !event.currentTarget.contains(event.relatedTarget)
        )
          setDropping(false)
      }}
      onDrop={drop}
    >
      <Show when={dropError()}>
        <p role="alert">{dropError()}</p>
      </Show>
      <TextTriggerMenu
        field={input()}
        char="@"
        label="Attach a file or thread"
        loadingLabel="Listing files…"
        emptyLabel="No matching files or threads"
        load={loadMentions}
        onSelect={attach}
        onOpenChange={open => {
          if (!open) files.forget()
        }}
        renderItem={item => (
          <>
            <Show
              when={referencedThread(item.value)}
              fallback={<AgentFileIcon path={item.value} />}
            >
              <Icon name="message-square" size={14} class="shrink-0" />
            </Show>
            <span class="truncate">{item.label}</span>
          </>
        )}
      />
      <TextTriggerMenu
        field={input()}
        char="/"
        label="Commands"
        hideEmpty
        // A slash inside a sentence or path is just text.
        load={query => (draft().trim() === `/${query}` ? commands(query) : [])}
        onSelect={runCommand}
        renderItem={item => (
          <>
            <span>{item.label}</span>
            <span class="truncate font-sans text-[var(--salp-text-muted)]">
              {listed.find(command => command.value === item.value)?.description}
            </span>
          </>
        )}
      />
      <Show when={hasContext()}>
        <AgentContextRow aria-label="Context">
          <Show when={ui.state.includeActiveFile && ui.state.activeFileName}>
            <AgentContextChip
              icon="file"
              label={ui.state.activeFileName!}
              removeLabel="Remove current file context"
              onRemove={() => ui.run({ type: 'toggleActiveFile' })}
            />
          </Show>
          <Show when={ui.state.selection}>
            <AgentContextChip
              icon="text-cursor"
              label="Selection"
              removeLabel="Remove selection"
              onRemove={() => ui.run({ type: 'clearSelection' })}
            />
          </Show>
          <For each={mentions()}>
            {path => (
              <TooltipArea content={referenceLabel(ui.state.threads, path).full}>
                <AgentContextChip
                  icon={isImagePath(path) ? undefined : referenceLabel(ui.state.threads, path).icon}
                  leading={isImagePath(path) ? <AgentAttachmentThumb path={path} /> : undefined}
                  label={referenceLabel(ui.state.threads, path).short}
                  removeLabel={`Remove ${referenceLabel(ui.state.threads, path).full}`}
                  onRemove={() =>
                    ui.run({
                      type: 'mentions',
                      thread: props.threadId,
                      paths: mentions().filter(entry => entry !== path)
                    })
                  }
                />
              </TooltipArea>
            )}
          </For>
        </AgentContextRow>
      </Show>
      <Textarea
        appearance="plain"
        leading={
          props.variant === 'bar' ? (
            <Icon name="sparkles" size={16} class="text-[var(--salp-accent)]" />
          ) : undefined
        }
        ariaLabel={props.variant === 'bar' ? 'Ask the agent' : 'Agent prompt'}
        value={draft()}
        onValueChange={value => {
          recalled = -1
          setDraft(value)
        }}
        rows={props.variant === 'bar' ? 1 : 2}
        autoResize
        maxRows={8}
        disabled={!connected()}
        inputRef={setInput}
        placeholder={
          connecting()
            ? 'Connecting to the agent…'
            : !connected()
              ? 'Connect Claude Code or Codex to start'
              : desk() && ui.state.selection
                ? 'Ask about the selection · it gets a thread of its own'
                : running()
                  ? thread()?.canSteer
                    ? 'Enter queues this next · ⌘Enter sends it now'
                    : 'Add a follow-up — it runs next'
                  : suggestion()
                    ? `${suggestion()}  ⇥`
                    : desk()
                      ? 'Hand out work, ask how it goes or say how it played · @ writes to one thread'
                      : thread()?.side
                        ? 'Ask about this work · nothing is changed'
                        : 'Describe a feature or a fix · @ for files and threads · / for commands'
        }
        inputProps={{
          onKeyDown: keydown,
          onPaste: paste,
          onFocus: () => ui.run({ type: 'captureSelection' })
        }}
      />
      <AgentComposerToolbar>
        <AgentModelSettings threadId={props.threadId} />
        <Show when={props.variant === 'pane' && !thread()?.side && thread()}>
          {current => <AgentModeMenu threadId={current().id} mode={current().mode} />}
        </Show>
        <ToolbarToggleButton
          icon="file"
          label="Include current file"
          pressed={ui.state.includeActiveFile}
          onPressedChange={() => ui.run({ type: 'toggleActiveFile' })}
          size="xs"
        />
        <ToolbarToggleButton
          icon="globe"
          label="Web search"
          pressed={ui.state.webSearch}
          onPressedChange={() => ui.run({ type: 'toggleWebSearch' })}
          size="xs"
        />
        <span class="flex-1" />
        <Show when={props.variant === 'pane' && thread()}>
          {current => <AgentUsage thread={current()} open={usage()} onOpenChange={setUsage} />}
        </Show>
        <Show when={running() && draft().trim() && thread()?.canSteer}>
          <ToolbarButton
            icon="corner-down-right"
            label="Steer message"
            shortcuts={['mod', 'enter']}
            size="xs"
            onClick={() => submit(true)}
          />
        </Show>
        <Show when={running()}>
          <ToolbarButton
            icon="square"
            label="Stop agent"
            shortcuts={props.variant === 'pane' ? ['esc'] : undefined}
            size="xs"
            onClick={() => ui.run({ type: 'stop', thread: props.threadId! })}
          />
        </Show>
        <Show when={!running() || draft().trim()}>
          <ToolbarButton
            icon="arrow-up"
            label={running() ? 'Queue message' : 'Send message'}
            tone="primary"
            variant="solid"
            size="xs"
            disabled={!connected() || !draft().trim()}
            onClick={() => submit()}
          />
        </Show>
      </AgentComposerToolbar>
    </AgentComposerFrame>
  )
}
