import {
  acceptCompletion,
  closeCompletion,
  completionStatus,
  currentCompletions,
  moveCompletionSelection,
  selectedCompletionIndex,
  setSelectedCompletion,
  startCompletion
} from '@codemirror/autocomplete'
import { Prec, StateEffect, type Extension } from '@codemirror/state'
import { keymap, type Command, type EditorView } from '@codemirror/view'
import { LSPPlugin } from './plugin'
import { clearSnippetSessions, nextSnippetStop, prevSnippetStop } from './snippet'
import {
  clearIncompleteCompletion,
  completionSessionLifecycle,
  hasPendingCompletionTooltip,
  type CompletionSessionReset,
  type CompletionSessionResetReason
} from './completion'

const chooseCompletion = StateEffect.define<undefined>()

function choose(view: EditorView) {
  view.dispatch({ effects: chooseCompletion.of(undefined) })
}

function closeAndCancelCompletion(view: EditorView): boolean {
  const closed = closeCompletion(view)
  const plugin = LSPPlugin.get(view)
  if (plugin) clearIncompleteCompletion(plugin)
  if (!closed) return false
  // CodeMirror closes a pending source visually but only aborts its query on a
  // reset transaction. A same-selection reset is doc-neutral and ensures an
  // dismissing the menu also cancels the LSP request instead of doing wasted work.
  view.dispatch({ selection: view.state.selection })
  return true
}

function dismissCompletion(view: EditorView): boolean {
  return closeAndCancelCompletion(view) || clearSnippetSessions(view)
}

function navigate(forward: boolean, by: 'option' | 'page' = 'option'): Command {
  const move = moveCompletionSelection(forward)
  return view => {
    if (by === 'option') {
      if (!move(view)) return hasPendingCompletionTooltip(view)
    } else {
      const options = currentCompletions(view.state)
      if (!options.length) return hasPendingCompletionTooltip(view)
      const listId = view.contentDOM.getAttribute('aria-controls')
      const list = listId ? view.dom.ownerDocument.getElementById(listId) : null
      const rowHeight = (list?.firstElementChild as HTMLElement | null)?.offsetHeight ?? 0
      // Geometry can be unavailable on the first frame. Never select NaN or
      // hand PageUp/PageDown to document scrolling while the list is open.
      const step =
        list && rowHeight > 0 ? Math.max(2, Math.floor(list.clientHeight / rowHeight) - 1) : 10
      const selected = selectedCompletionIndex(view.state)
      const next =
        selected == null
          ? forward
            ? 0
            : options.length - 1
          : Math.max(0, Math.min(options.length - 1, selected + (forward ? step : -step)))
      view.dispatch({ effects: setSelectedCompletion(next) })
    }
    choose(view)
    return true
  }
}

/** One keyboard policy shared by standalone and host-mounted LSP editors. */
export function salpCompletionKeymap(resetSession: CompletionSessionReset = () => {}): Extension {
  const pendingExplicitStarts = new WeakMap<EditorView, ReturnType<typeof setTimeout>>()
  const reset = (reason: CompletionSessionResetReason, view: EditorView) => {
    const pendingExplicitStart = pendingExplicitStarts.get(view)
    if (pendingExplicitStart != null) {
      clearTimeout(pendingExplicitStart)
      pendingExplicitStarts.delete(view)
    }
    resetSession(reason, view)
  }
  const start: Command = view => {
    const wasPending = completionStatus(view.state) === 'pending'
    if (completionStatus(view.state) !== null) closeCompletion(view)
    const plugin = LSPPlugin.get(view)
    if (plugin) clearIncompleteCompletion(plugin)
    reset('explicit', view)
    choose(view)
    if (wasPending) {
      // CodeMirror keeps one running query per source. Cancellation settles
      // that query in a microtask, so start the explicit replacement on the
      // next task after the old slot has been released.
      const pendingExplicitStart = setTimeout(() => {
        pendingExplicitStarts.delete(view)
        startCompletion(view)
      }, 0)
      pendingExplicitStarts.set(view, pendingExplicitStart)
      return true
    }
    return startCompletion(view)
  }
  const enter: Command = view => {
    // Once a selectable suggestion is visible, Enter always accepts it.
    if (acceptCompletion(view)) return true
    return hasPendingCompletionTooltip(view)
  }
  const escape: Command = view => {
    const hadPendingExplicitStart = pendingExplicitStarts.has(view)
    const dismissed = dismissCompletion(view)
    if (hadPendingExplicitStart) reset('closed', view)
    return dismissed || hadPendingExplicitStart
  }
  return [
    completionSessionLifecycle(reset, true),
    Prec.highest(
      keymap.of([
        { key: 'Ctrl-Space', run: start, preventDefault: true },
        { key: 'ArrowDown', run: navigate(true) },
        { key: 'ArrowUp', run: navigate(false) },
        { key: 'PageDown', run: navigate(true, 'page') },
        { key: 'PageUp', run: navigate(false, 'page') },
        { key: 'Enter', run: enter },
        // An open suggestion owns Tab; snippets and indentation are fallbacks.
        {
          key: 'Tab',
          run: view =>
            acceptCompletion(view) || hasPendingCompletionTooltip(view) || nextSnippetStop(view),
          shift: view => hasPendingCompletionTooltip(view) || prevSnippetStop(view)
        },
        { key: 'Escape', run: escape }
      ])
    )
  ]
}
