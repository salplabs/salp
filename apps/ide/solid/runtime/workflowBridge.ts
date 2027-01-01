import { createMemo, createSignal, onCleanup } from '@solidjs/signals'

import type { WorkflowChoice, WorkflowRequest } from '../workflows/contracts'

type Dirty = { title: string; description: string; allowSave?: boolean }
type Close = { token: object; busy: boolean; files: readonly string[]; count: number }
/** `resolve` says whether the folder may become a project. */
type Setup = { name: string; packs: readonly string[]; resolve(create: boolean): void }
export type WorkflowSource = {
  dirty(): Dirty | null
  setup(): Setup | null
  close(): Close | null
  current(): { dirty: Dirty | null; close: Close | null; setup: Setup | null }
  resolveDirty(choice: 'save' | 'discard' | 'cancel'): void
  resolveClose(choice: 'save' | 'discard' | 'cancel'): void | Promise<void>
}

/** Tickets remain attached to the originating request, including across focus handoffs. */
export function useWorkbenchWorkflows(source: WorkflowSource) {
  const ids = new WeakMap<object, number>()
  const settled = new WeakSet<object>()
  const activeClose = new Set<object>()
  const [pendingClose, setPendingClose] = createSignal(new Set<object>())
  let serial = 0
  let disposed = false
  const id = (request: object) => {
    let value = ids.get(request)
    if (value === undefined) {
      value = ++serial
      ids.set(request, value)
    }
    return value
  }
  const requests = createMemo<WorkflowRequest[]>(() => {
    const dirty = source.dirty()
    const close = source.close()
    const setup = source.setup()
    return [
      ...(dirty
        ? [
            {
              id: id(dirty),
              kind: 'dirty' as const,
              title: dirty.title,
              description: dirty.description,
              allowSave: dirty.allowSave !== false,
              busy: false,
              files: [],
              count: 0
            }
          ]
        : []),
      ...(close
        ? [
            {
              id: id(close.token),
              kind: 'close' as const,
              title: 'Unsaved changes',
              description: `Do you want to save ${close.count} unsaved file${close.count === 1 ? '' : 's'}?`,
              allowSave: true,
              busy: close.busy || pendingClose().has(close.token),
              files: [...close.files],
              count: close.count
            }
          ]
        : []),
      ...(setup
        ? [
            {
              id: id(setup),
              kind: 'setup' as const,
              title: `Set up “${setup.name}”?`,
              description:
                'This folder has packs but no config.json, which Salp needs to open it. Salp adds that file, and a .gitignore if there is none. Your pack files stay as they are.',
              allowSave: false,
              busy: false,
              files: [...setup.packs],
              count: setup.packs.length
            }
          ]
        : [])
    ]
  })
  function resolveOnce(token: object, operation: () => void) {
    if (settled.has(token)) return
    settled.add(token)
    try {
      return operation()
    } catch (cause) {
      settled.delete(token)
      throw cause
    }
  }
  function resolveWorkflow(requestId: number, choice: WorkflowChoice) {
    if (disposed) return
    const { dirty, close, setup } = source.current()
    if (setup && id(setup) === requestId && ['create', 'cancel'].includes(choice)) {
      return resolveOnce(setup, () => setup.resolve(choice === 'create'))
    }
    if (dirty && id(dirty) === requestId && ['save', 'discard', 'cancel'].includes(choice)) {
      if (choice === 'save' && dirty.allowSave === false) return
      return resolveOnce(dirty, () => source.resolveDirty(choice as 'save' | 'discard' | 'cancel'))
    }
    if (
      close &&
      id(close.token) === requestId &&
      !close.busy &&
      !activeClose.has(close.token) &&
      ['save', 'discard', 'cancel'].includes(choice)
    ) {
      // Source busy normally changes synchronously, but its plain snapshot reaches Solid later.
      // Keep an admission guard until the promise settles so rapid actions cannot cross that gap.
      activeClose.add(close.token)
      setPendingClose(new Set(activeClose))
      const finish = () => {
        if (disposed) return
        activeClose.delete(close.token)
        setPendingClose(new Set(activeClose))
      }
      try {
        return Promise.resolve(
          source.resolveClose(choice as 'save' | 'discard' | 'cancel')
        ).finally(finish)
      } catch (cause) {
        finish()
        throw cause
      }
    }
  }
  onCleanup(() => {
    disposed = true
    activeClose.clear()
  })
  return { requests, commands: { resolveWorkflow } }
}
