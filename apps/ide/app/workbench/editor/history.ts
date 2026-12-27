import type { ResourceTransaction } from '@salpland/ide-core/workspace'
import { HistoryEntries } from './historyEntries'
export { CompactStringHistory } from './compactStringHistory'
export { diffStrings, applyStringPatch, type StringPatch } from './stringPatch'

export interface HistoryController {
  readonly canUndo: boolean
  readonly canRedo: boolean
  undo(): void | Promise<void>
  redo(): void | Promise<void>
}

/**
 * Editor selections around a transition, opaque to history (for example
 * CodeMirror selection JSON). Undo restores `selectionBefore`, redo
 * `selectionAfter`, like an editor's cursor state.
 */
export type HistorySelections = {
  selectionBefore?: unknown
  selectionAfter?: unknown
}

export type HistoryTransition<T> = HistorySelections & {
  before: T
  after: T
  label?: string
  transaction?: ResourceTransaction
}

export type UndoItem<T> = HistoryTransition<T> & {
  direction: 'undo'
}

export type RedoItem<T> = HistoryTransition<T> & {
  direction: 'redo'
}

type HistoryOptions<T> = {
  /** Maximum number of transitions retained. */
  limit?: number
  equals?: (left: T, right: T) => boolean
  clone?: (value: T) => T
  changed?(revision: number): void
  track?(): void
}

/** Shared surface for generic and compact string histories. */
export interface ReversibleHistory<T> {
  readonly revision: { readonly value: number }
  readonly canUndo: boolean
  readonly canRedo: boolean
  readonly dirty: boolean
  readonly position: number
  readonly dirtyPointer: number
  readonly undoSize: number
  readonly redoSize: number
  peekUndo(): UndoItem<T> | undefined
  peekRedo(): RedoItem<T> | undefined
  push(transition: HistoryTransition<T>): boolean
  mergeLast(transition: HistoryTransition<T>): boolean
  undo(): RedoItem<T> | undefined
  redo(): UndoItem<T> | undefined
  reset(): void
  markClean(): void
  transactionEntries?(direction: 'undo' | 'redo'): ResourceTransaction[]
}

/**
 * A bounded, clone-safe history of reversible state transitions.
 *
 * The transition itself is direction-neutral. UndoItem and RedoItem are
 * typed views over that transition as it moves between the two sides of the
 * history. Consumers restore `before` for undo and `after` for redo.
 */
export class History<T>
  extends HistoryEntries<HistoryTransition<T>>
  implements ReversibleHistory<T>
{
  private readonly equals: (left: T, right: T) => boolean
  private readonly clone: (value: T) => T
  private readonly changedCallback?: (revision: number) => void

  constructor(options: HistoryOptions<T> = {}) {
    super(options)
    this.changedCallback = options.changed
    this.equals = options.equals ?? Object.is
    this.clone = options.clone ?? ((value: T) => value)
  }

  protected notifyChanged(revision: number): void {
    this.changedCallback?.(revision)
  }

  peekUndo(): UndoItem<T> | undefined {
    const transition = this.entries[this.cursor - 1]
    return transition ? this.asUndo(transition) : undefined
  }

  peekRedo(): RedoItem<T> | undefined {
    const transition = this.entries[this.cursor]
    return transition ? this.asRedo(transition) : undefined
  }

  /**
   * Record a new transition. A new branch always discards the redo side.
   */
  push(transition: HistoryTransition<T>): boolean {
    return this.pushTransition(this.cloneTransition(transition))
  }

  /**
   * Extend the most recent transition without changing its original state.
   * This is used by editors that expose a continuous input burst as several
   * source updates (for example CodeMirror typing).
   */
  mergeLast(transition: HistoryTransition<T>): boolean {
    const current = this.mergeableEntry()
    if (!current || !this.equals(current.after, transition.before)) {
      return false
    }
    if (this.equals(current.after, transition.after)) {
      return false
    }
    current.after = this.clone(transition.after)
    current.label = transition.label
    // A merged group restores the selection from before its first edit and after its latest one.
    current.selectionBefore ??= transition.selectionBefore
    if (transition.selectionAfter !== undefined) current.selectionAfter = transition.selectionAfter
    this.changed()
    return true
  }

  private pushTransition(transition: HistoryTransition<T>): boolean {
    // A projection may publish the same state more than once (for example
    // when a pane flushes during a remount). It must not create a phantom
    // history position or discard an otherwise valid redo branch.
    if (this.equals(transition.before, transition.after)) return false
    if (this.cursor > 0) {
      const current = this.entries[this.cursor - 1]
      if (current && this.equals(current.after, transition.after)) return false
    }
    return this.record(transition)
  }

  /** Move one transition to the redo side. */
  undo(): RedoItem<T> | undefined {
    const transition = this.entries[this.cursor - 1]
    if (!transition) return undefined
    this.cursor--
    this.changed()
    return this.asRedo(transition)
  }

  /** Move one transition to the undo side. */
  redo(): UndoItem<T> | undefined {
    const transition = this.entries[this.cursor]
    if (!transition) return undefined
    this.cursor++
    this.changed()
    return this.asUndo(transition)
  }

  private asUndo(transition: HistoryTransition<T>): UndoItem<T> {
    return { ...this.cloneTransition(transition), direction: 'undo' }
  }

  private asRedo(transition: HistoryTransition<T>): RedoItem<T> {
    return { ...this.cloneTransition(transition), direction: 'redo' }
  }

  private cloneTransition(transition: HistoryTransition<T>): HistoryTransition<T> {
    return {
      before: this.clone(transition.before),
      after: this.clone(transition.after),
      label: transition.label,
      transaction: transition.transaction,
      selectionBefore: transition.selectionBefore,
      selectionAfter: transition.selectionAfter
    }
  }
}

export function createHistoryController(options: {
  canUndo: () => boolean
  canRedo: () => boolean
  undo: () => void | Promise<void>
  redo: () => void | Promise<void>
}): HistoryController {
  const controller = {
    undo: options.undo,
    redo: options.redo
  } as HistoryController
  Object.defineProperties(controller, {
    canUndo: { enumerable: true, get: options.canUndo },
    canRedo: { enumerable: true, get: options.canRedo }
  })
  return controller
}

export function historyControllerFor<T>(resource?: {
  history?: Pick<ReversibleHistory<T>, 'canUndo' | 'canRedo'>
  undo?: () => void | Promise<void>
  redo?: () => void | Promise<void>
}): HistoryController | undefined {
  if (!resource || (!resource.history && (!resource.undo || !resource.redo))) return undefined
  return {
    get canUndo() {
      return resource.history?.canUndo ?? false
    },
    get canRedo() {
      return resource.history?.canRedo ?? false
    },
    undo: () => resource.undo?.(),
    redo: () => resource.redo?.()
  }
}
