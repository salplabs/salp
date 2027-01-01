import type { WorkspacePlanProgress } from '@salplabs/ide-core/workspace'
import { createSignal } from '@solidjs/signals'

export type TaskProgress = {
  id: number
  startedAt: number
  label: string
  icon: string
  detail?: string
  completed?: number
  total?: number
  error?: string
}
export type ProgressTask = {
  update(progress: Partial<Omit<TaskProgress, 'id' | 'startedAt' | 'error'>>): void
  finish(): void
  fail(cause: unknown): void
}

/** Tasks own their lifetime; closing a view never cancels its physical work. */
export function createTaskProgress(options: { intervalMs?: number } = {}) {
  const interval = options.intervalMs ?? 50
  let next = 0
  let lastPublished = -Infinity
  let timer: ReturnType<typeof setTimeout> | undefined
  type Entry = { value: TaskProgress; pending: Partial<TaskProgress>; settled: boolean }
  const entries = new Map<number, Entry>()
  const [tasks, publish] = createSignal<readonly TaskProgress[]>([])
  function flush() {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    lastPublished = Date.now()
    const values: TaskProgress[] = []
    for (const entry of entries.values()) {
      if (Object.keys(entry.pending).length) {
        entry.value = { ...entry.value, ...entry.pending }
        entry.pending = {}
      }
      values.push(entry.value)
    }
    publish(values)
  }
  function start(input: Omit<TaskProgress, 'id' | 'error' | 'startedAt'>): ProgressTask {
    const id = ++next
    const entry: Entry = {
      value: { ...input, id, startedAt: Date.now() },
      pending: {},
      settled: false
    }
    entries.set(id, entry)
    flush()
    return {
      update(patch) {
        if (entry.settled) return
        // Merge in O(1) without allocating snapshots or invalidating the UI per
        // item. One shared timer publishes at most 20 times/second under load.
        Object.assign(entry.pending, patch)
        const delay = Math.max(0, lastPublished + interval - Date.now())
        if (delay === 0) flush()
        else timer ??= setTimeout(flush, delay)
      },
      finish() {
        if (entry.settled) return
        entry.settled = true
        entries.delete(id)
        flush()
      },
      fail(cause) {
        if (entry.settled) return
        entry.settled = true
        entry.pending.error =
          (cause instanceof Error ? cause.message : String(cause)) || 'Task failed'
        flush()
      }
    }
  }
  return {
    tasks,
    start,
    dismiss(id: number) {
      if (entries.get(id)?.value.error) {
        entries.delete(id)
        flush()
      }
    }
  }
}

export const taskProgress = createTaskProgress()

/** Numeric counts describe actual reads/publications; planning stays indeterminate. */
export function updateWorkspaceTask(task: ProgressTask, progress: WorkspacePlanProgress) {
  task.update({
    detail:
      progress.phase === 'plan'
        ? 'Planning changes'
        : `${progress.phase === 'read' ? 'Reading' : 'Publishing'} ${progress.completed} of ${progress.total} files${progress.path ? ` · ${progress.path}` : ''}`,
    completed: progress.completed,
    total: progress.phase === 'plan' ? undefined : progress.total
  })
}
