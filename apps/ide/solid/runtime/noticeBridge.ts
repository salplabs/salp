import { createEffect, createSignal, onCleanup, runWithOwner, untrack } from '@solidjs/signals'

import type { NoticeDependencies } from './serviceContracts'
import type { WorkspaceNoticeAction, WorkspaceNoticesSnapshot } from '../notices/contracts'

/** One projection over canonical owners. Old confirmations never target a replacement project/resource. */
export function useWorkbenchNotices(
  page: NoticeDependencies,
  reportError: (cause: unknown) => void
) {
  const { library, files, editor, shell } = page
  const revision = createSignal(0)
  const pending = createSignal(false)
  let active = true,
    busy = false,
    version = 0
  const paths = () => [
    ...new Set([
      ...library.recovery.retainedPaths[0](),
      ...library.recovery.conflictPaths(),
      ...files.conflicts.choices().map(choice => choice.path)
    ])
  ]
  const signature = (command: boolean) =>
    JSON.stringify(
      paths().map(path => [
        path,
        editor.documents.resources
          .forPath(path)
          .map(resource =>
            command && 'snapshot' in resource && typeof resource.snapshot === 'function'
              ? resource.snapshot().revision
              : resource.revision.value
          )
      ])
    )
  const identity = () => ({
    project: library.workspace.currentProject(),
    activation: editor.documents.controller.revision,
    resources: untrack(() => signature(true))
  })
  let binding = untrack(identity)
  const synchronize = () => {
    const next = untrack(identity)
    if (
      next.project !== binding.project ||
      next.activation !== binding.activation ||
      next.resources !== binding.resources
    ) {
      binding = next
      busy = false
      version++
      runWithOwner(null, () => {
        revision[1](version)
        pending[1](false)
      })
    }
  }
  createEffect(
    () => [library.workspace.project(), editor.documents.activationRevision(), signature(false)],
    synchronize
  )
  onCleanup(() => {
    active = false
  })
  const recovery: NonNullable<WorkspaceNoticesSnapshot['recovery']> = {
    get error() {
      return library.recovery.error[0]()
    },
    get retainedPaths() {
      return library.recovery.retainedPaths[0]()
    },
    get conflicts() {
      return library.recovery.conflictChoices()
    },
    get busy() {
      return library.recovery.busy[0]() || pending[0]()
    }
  }
  const state: WorkspaceNoticesSnapshot = {
    get revision() {
      return revision[0]()
    },
    get recovery() {
      return shell.hasProject ? recovery : null
    },
    files: {
      get error() {
        return files.conflicts.error[0]()
      },
      get choices() {
        return files.conflicts.choices()
      },
      get busy() {
        return files.conflicts.busy[0]() || pending[0]()
      }
    }
  }
  async function run(action: WorkspaceNoticeAction) {
    synchronize()
    if (!active || busy || action.revision !== version) return
    const recovery = untrack(() => state.recovery)
    if (action.kind === 'file') {
      if (state.files.busy || !state.files.choices.some(choice => choice.path === action.path))
        return
    } else {
      if (!recovery || recovery.busy) return
      if (action.kind === 'discard' && !recovery.retainedPaths.length) return
      if (
        action.kind === 'recovery' &&
        !recovery.conflicts.some(
          choice => choice.path === action.path && (!action.useDisk || choice.canUseDisk)
        )
      )
        return
    }
    const ticket = version
    busy = true
    runWithOwner(null, () => pending[1](true))
    try {
      if (action.kind === 'file') await files.conflicts.resolve(action.path, action.useDisk)
      else if (action.kind === 'recovery')
        await library.recovery.resolveConflict(action.path, action.useDisk)
      else if (action.kind === 'retry') await library.recovery.retry()
      else if (action.kind === 'download') await library.recovery.download()
      else await library.recovery.discardRetained()
    } catch (cause) {
      if (active && ticket === version) reportError(cause)
    } finally {
      if (active && ticket === version) {
        busy = false
        runWithOwner(null, () => pending[1](false))
      }
    }
  }
  return { state, run }
}
