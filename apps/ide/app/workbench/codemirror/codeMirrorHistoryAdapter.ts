import { Prec, type Extension, type Transaction } from '@codemirror/state'
import { keymap, type ViewUpdate } from '@codemirror/view'

export type CodeMirrorHistoryResource = {
  readonly history: {
    readonly canUndo: boolean
    readonly canRedo: boolean
  }
  undo(): unknown
  redo(): unknown
}

type CodeMirrorHistoryDirection = 'undo' | 'redo'

export type CodeMirrorHistoryAdapter = {
  readonly extension: Extension
  historyGroup(update: ViewUpdate): string | undefined
  reset(): void
  dispose(): void
}

const GROUP_DELAY = 500

/** Return the CodeMirror input category that can be coalesced into one edit. */
export function historyGroupKind(
  transactions: readonly Transaction[]
): 'typing' | 'deletion' | null {
  const transaction =
    transactions.findLast(candidate => candidate.docChanged) ?? transactions.at(-1)
  if (!transaction) return null
  if (transaction.isUserEvent('input.type')) return 'typing'
  if (transaction.isUserEvent('delete')) return 'deletion'
  return null
}

/** Execute a shared-resource history command from a CodeMirror key binding. */
export function runCodeMirrorHistory(
  resource: CodeMirrorHistoryResource | undefined,
  direction: CodeMirrorHistoryDirection
): boolean {
  if (!resource) return false
  const available = direction === 'undo' ? resource.history.canUndo : resource.history.canRedo
  if (!available) return false

  try {
    const result = direction === 'undo' ? resource.undo() : resource.redo()
    void Promise.resolve(result).catch(() => undefined)
    return true
  } catch {
    return false
  }
}

/**
 * Adapts CodeMirror's keyboard and input-group semantics to a shared history.
 * The document resource remains the history owner; CodeMirror only supplies
 * the input grouping and keyboard surface.
 */
export function createCodeMirrorHistoryAdapter(
  getResource: () => CodeMirrorHistoryResource | undefined
): CodeMirrorHistoryAdapter {
  // Groups are consumed by a shared resource, including across view/HMR lifetimes.
  const owner = crypto.randomUUID()
  let sequence = 0
  let activeKind: ReturnType<typeof historyGroupKind> = null
  let activeGroup: string | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  function reset() {
    activeKind = null
    activeGroup = undefined
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  function historyGroup(update: ViewUpdate): string | undefined {
    if (update.selectionSet && !update.docChanged) {
      reset()
      return undefined
    }

    const kind = historyGroupKind(update.transactions)
    if (!kind) {
      reset()
      return undefined
    }

    if (kind !== activeKind || !activeGroup) {
      activeKind = kind
      activeGroup = `codemirror:${owner}:${++sequence}`
    }
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(reset, GROUP_DELAY)
    return activeGroup
  }

  const extension = Prec.high(
    keymap.of([
      {
        key: 'Mod-z',
        run: () => runCodeMirrorHistory(getResource(), 'undo')
      },
      {
        key: 'Mod-Shift-z',
        run: () => runCodeMirrorHistory(getResource(), 'redo')
      },
      {
        key: 'Mod-y',
        run: () => runCodeMirrorHistory(getResource(), 'redo')
      }
    ])
  )

  return {
    extension,
    historyGroup,
    reset,
    dispose: reset
  }
}
