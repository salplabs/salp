import {
  createEffect,
  createMemo,
  createSignal,
  getContext,
  onCleanup,
  untrack
} from '@solidjs/signals'
import type { AgentAction } from '../../agent/contracts'
import type { EditorPaneHandle } from '../../../app/workbench/editor/editorRegistry'
import type { NativeFeaturePane } from '../../editor/nativePane'
import type { NativePaneAdapterInput } from '../editor/nativePaneInput'
import { NativeAgentKey } from './useNativeAgent'

/** A borrowed presentation over the session's single Agent controller. */
export function useNativeAgentPane(input: NativePaneAdapterInput) {
  return useAgentPresentation(input, 'agent')
}

/** The change review tab; its reviewed file follows the tab without remounting the pane. */
export function useNativeAgentReviewPane(input: NativePaneAdapterInput) {
  return useAgentPresentation(input, 'agent-review')
}

function useAgentPresentation(input: NativePaneAdapterInput, kind: 'agent' | 'agent-review') {
  const agent = getContext(NativeAgentKey)
  const [pane, setPane] = createSignal<NativeFeaturePane | null>(null)
  const [handle, setHandle] = createSignal<EditorPaneHandle | null>(null)
  const admission = createMemo(
    () => [input.key(), input.session(), input.context()?.tab.kind === kind] as const,
    {
      equals: (before, next) => before?.every((value, index) => value === next[index]) ?? false
    }
  )
  // The review tab switches files in place; listeners hear about it like any agent change.
  const file = createMemo(() => (kind === 'agent-review' ? String(input.props().file ?? '') : ''))
  const listeners = new Set<() => void>()
  createEffect(
    file,
    () => {
      for (const listener of [...listeners]) listener()
    },
    { defer: true }
  )
  createEffect(admission, ([key, session, ready]) =>
    untrack(() => {
      setPane(null)
      setHandle(null)
      const tab = session?.tab
      if (
        !agent ||
        !ready ||
        !session ||
        (tab?.kind !== 'agent' && tab?.kind !== 'agent-review') ||
        tab.kind !== kind
      )
        return
      let active = true
      const current = () =>
        active && input.isCurrent(session, key) && input.context()?.tab.kind === kind
      setPane({
        type: 'feature',
        renderer: kind,
        key,
        connectionId: Symbol(`${kind}-pane`),
        model: {
          getSnapshot: () =>
            kind === 'agent-review'
              ? { agent: agent.getSnapshot(), threadId: tab.threadId, file: untrack(file) }
              : { agent: agent.getSnapshot(), threadId: tab.threadId },
          subscribe: (listener: () => void) => {
            const stop = agent.subscribe(listener)
            listeners.add(listener)
            return () => {
              listeners.delete(listener)
              stop()
            }
          },
          commands: {
            dispatch: (owner: number, action: AgentAction) =>
              current() ? agent.commands.dispatch(owner, action) : Promise.resolve(),
            showPane: (owner: number, thread: string) =>
              current() ? agent.commands.showPane(owner, thread) : () => {},
            listFiles: (owner: number, signal: AbortSignal) =>
              current() ? agent.commands.listFiles(owner, signal) : Promise.resolve([]),
            listSkills: (owner: number) =>
              current() ? agent.commands.listSkills(owner) : Promise.resolve([]),
            threadMenu: (owner: number, thread: string) =>
              current() ? agent.commands.threadMenu(owner, thread) : [],
            readAttachment: (owner: number, path: string) =>
              current() ? agent.commands.readAttachment(owner, path) : Promise.resolve(null),
            requestIcon: (owner: number, path: string) => {
              if (current()) agent.commands.requestIcon(owner, path)
            }
          }
        }
      })
      setHandle({})
      return () => {
        active = false
      }
    })
  )
  onCleanup(() => {
    setPane(null)
    setHandle(null)
    listeners.clear()
  })
  return { pane, handle }
}
