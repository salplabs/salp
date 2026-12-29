import {
  createEffect,
  createMemo,
  createSignal,
  isPending,
  lazy,
  Loading,
  onSettled,
  Show,
  untrack
} from 'solid-js'
import { Portal } from '@solidjs/web'
import { AgentPill, MorphDock, type MorphDockApi, ViewShown, classes } from '@salpland/ui'
import { threadActivity } from './AgentActivity'
import { useAgent } from './AgentContext'

const AgentSummonPanel = lazy(() =>
  import('./AgentSummonPanel').then(module => ({ default: module.AgentSummonPanel }))
)

/** With a `dock` the pill sits in the status bar and the panel morphs up from it; otherwise it floats bottom-center. */
/** Docked, the surface reads as part of the footer: transparent while collapsed, with the hover tint on the whole pill.
 * `data-expanded` flips when the morph starts opening and after it has folded, so the color change is chained to the
 * start of the enter and the end of the exit instead of fighting the geometry. */
/** Lifts the unfolded panel to a 10px window inset, clear of the rounded window corners. */
const DOCKED_LIFT = '-translate-y-[7px]'

export function AgentSummon(props: { dock?: HTMLElement | null }) {
  const ui = useAgent()
  const [open, setOpen] = createSignal(false)
  const panelMounted = createMemo<boolean>(prev => prev === true || (open() && ui.state.canEdit))
  // Raised from the window edge while the panel is unfolded. It rises with the open and drops with the close, so the
  // collapsed pill never moves on its own.
  const [lifted, setLifted] = createSignal(false)
  let dock: MorphDockApi | undefined
  /** The panel's composer registers late, once its thread has loaded. */
  let focus: (() => void) | undefined
  const registerFocus = (value: (() => void) | undefined) => {
    focus = value
    if (value) queueMicrotask(() => dock?.settleFocus())
  }
  /** The Desk, unless the panel shows a single thread. */
  const thread = createMemo(() => {
    const id = ui.state.panelId ?? ui.state.deskId
    return ui.thread(id)
  })
  // Provider status is an async read seeded idle, so isPending observes the canonical
  // refresh while providers are unknown; the panel expands only once it has landed.
  const [requested, setRequested] = createSignal(false)
  const status = createMemo(() => {
    if (!requested()) return 'idle' as const
    if (ui.providers().length || ui.state.hostError) return 'ready' as const
    return ui.run(ui.agent.refreshStatus).then(() => 'ready' as const)
  })
  const connecting = () => isPending(status) && open()
  const reply = createMemo(() =>
    thread()?.messages.at(-1)?.role === 'assistant' ? thread()!.messages.at(-1)! : null
  )
  const error = () =>
    reply()
      ?.parts.filter(part => part.type === 'error')
      .at(-1)?.text
  /** Threads on screen speak for themselves. */
  const hidden = createMemo(() => ui.threads().filter(entry => !entry.visible && !entry.archived))
  const waiting = createMemo(() =>
    hidden().filter(entry => entry.run?.approval || entry.run?.question)
  )
  const working = createMemo(() => hidden().filter(entry => entry.run))
  const pending = createMemo(() =>
    hidden()
      .filter(entry => !entry.take)
      .reduce(
        (total, entry) =>
          total + (entry.review?.groups.reduce((sum, group) => sum + group.files.length, 0) ?? 0),
        0
      )
  )
  const takes = createMemo(() => hidden().filter(entry => entry.take && entry.review).length)
  /** The one thing to know about all threads together, most urgent first. */
  const summary = createMemo(() => {
    const [first] = waiting()
    if (first)
      return {
        icon: 'message-circle-question',
        label:
          waiting().length > 1 ? `${waiting().length} threads need you` : `${first.title} needs you`
      }
    if (working().length)
      return {
        icon: 'loader-circle',
        label:
          working().length > 1
            ? `${working().length} threads working`
            : (threadActivity(working()[0]) ?? 'Working')
      }
    if (error()) return { icon: 'circle-alert', label: 'Agent needs attention' }
    if (pending())
      return {
        icon: 'git-compare-arrows',
        label: `${pending()} change${pending() === 1 ? '' : 's'} to review`
      }
    if (takes())
      return { icon: 'images', label: `${takes()} take${takes() === 1 ? '' : 's'} to compare` }
    return null
  })
  const pill = () =>
    !ui.state.canEdit
      ? null
      : connecting()
        ? 'Connecting to the agent…'
        : (summary()?.label ?? (props.dock ? 'Ask the agent' : null))
  const show = () => {
    if (!ui.state.canEdit) return
    if (open()) {
      dock?.focus()
      return
    }
    ui.agent.captureSelection()
    ui.agent.showInPanel(null)
    ui.run(ui.agent.openDesk)
    setRequested(true)
    setOpen(true)
  }
  // The dock returns focus to where the summon came from.
  const hide = () => setOpen(false)
  const openThread = () => {
    if (thread() && !thread()!.desk) ui.agent.openThread(thread()!.id)
    else ui.agent.newThread()
    hide()
  }
  createEffect(
    createMemo(() => ui.state.summonSignal),
    () => {
      untrack(show)
    },
    { defer: true }
  )
  createEffect(
    createMemo(() => ui.state.projectGeneration),
    () => {
      setOpen(false)
    }
  )
  createEffect(
    createMemo(() => ui.state.canEdit),
    canEdit => {
      if (!canEdit) setOpen(false)
    }
  )
  onSettled(() => {
    const shortcut = (event: KeyboardEvent) =>
      untrack(() => {
        if (
          !ui.state.canEdit ||
          event.isComposing ||
          event.key.toLowerCase() !== 'i' ||
          !(event.metaKey || event.ctrlKey) ||
          event.shiftKey ||
          event.altKey
        )
          return
        event.preventDefault()
        event.stopPropagation()
        if (open()) hide()
        else show()
      })
    // On the document, so a pending chord or a shortcut being recorded takes the key first.
    document.addEventListener('keydown', shortcut, true)
    return () => document.removeEventListener('keydown', shortcut, true)
  })
  const docked = () => !!props.dock
  const content = () => (
    // A panel beside the page: Escape inside it, or with focus nowhere, folds it;
    // Escape in the editor and presses elsewhere leave it be.
    <MorphDock
      class={classes(
        docked()
          ? 'pointer-events-none absolute bottom-[3px] left-1/2 z-40 flex -translate-x-1/2'
          : 'pointer-events-none fixed inset-x-0 bottom-10 z-40 flex justify-center px-4 max-lg:bottom-24',
        docked() &&
          'transition-[translate] duration-300 ease-[cubic-bezier(.3,0,.2,1)] motion-reduce:transition-none',
        docked() && lifted() && DOCKED_LIFT
      )}
      open={open() && ui.state.canEdit}
      ready={!connecting()}
      onOpenChange={next => (next ? show() : hide())}
      dismiss="panel"
      data-agent-summon
      preset="summon"
      anchor="bottom-center"
      width={672}
      folded={docked() ? 'flush' : 'floating'}
      surfaceClass="pointer-events-auto"
      focusPanel={() => focus?.()}
      api={api => {
        dock = api
      }}
      onPhaseChange={phase =>
        setLifted(phase === 'opening-main' || phase === 'opening-companion' || phase === 'expanded')
      }
      pill={trigger => (
        <Show when={!!pill()}>
          <AgentPill
            {...trigger}
            size={docked() ? 'sm' : 'md'}
            label={pill() ?? ''}
            icon={connecting() ? 'loader-circle' : (summary()?.icon ?? 'sparkles')}
            busy={connecting() || summary()?.icon === 'loader-circle'}
            shortcuts={['mod', 'I']}
            // Still connecting, the dock's own click cancels the open.
            onClick={() => (connecting() ? trigger.onClick() : show())}
            data-agent-pill
          />
        </Show>
      )}
    >
      <Show when={ui.state.canEdit && (panelMounted() || open())}>
        {/* Folded, the panel waits: a long reply must not cost anything that nobody sees. */}
        <ViewShown value={() => open() || lifted()}>
          <Loading>
            <AgentSummonPanel
              threadId={thread()?.id ?? null}
              onThread={openThread}
              onMinimize={hide}
              focusRef={registerFocus}
            />
          </Loading>
        </ViewShown>
      </Show>
    </MorphDock>
  )
  return (
    <Show when={props.dock} fallback={content()}>
      {dock => <Portal mount={dock()}>{content()}</Portal>}
    </Show>
  )
}
