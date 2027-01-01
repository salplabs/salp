import { Accessor, getOwner, onCleanup, onSettled, type Setter } from '@solidjs/signals'

type DirtyGuardAction = 'save' | 'discard' | 'cancel'

export type DirtyGuardRequest = {
  title: string
  description: string
  /** Revert/discard flows must not offer Save as a competing action. */
  allowSave?: boolean
  resolve: (action: DirtyGuardAction) => void
}

/**
 * Prompts before discarding dirty editor resources (project switch, unload, etc.).
 */
export function useDirtyWorkspaceGuard(options: {
  dirtyCount: Accessor<number>
  writeRequest: Setter<DirtyGuardRequest | null>
  hasPendingEdits?: () => boolean
  /** Canonical admission reads authoritative document state before UI settlement. */
  hasUnsavedChangesNow?: () => boolean
  /**
   * Called when the user chooses to discard. Returns false if there are newer edits by now, and
   * then the user is asked again.
   */
  onDiscard?: () => Promise<boolean>
}) {
  let confirming = false
  let currentRequest: DirtyGuardRequest | null = null

  function hasDirty(): boolean {
    return (
      (options.hasUnsavedChangesNow?.() ?? options.dirtyCount() > 0) ||
      Boolean(options.hasPendingEdits?.())
    )
  }

  function prompt(
    title: string,
    description: string,
    promptOptions: { allowSave?: boolean } = {}
  ): Promise<DirtyGuardAction> {
    // Keep the current decision attached to its original operation.
    if (currentRequest) return Promise.resolve('cancel')
    if (!hasDirty()) {
      return Promise.resolve('discard')
    }
    return new Promise(resolve => {
      const request: DirtyGuardRequest = {
        title,
        description,
        allowSave: promptOptions.allowSave,
        resolve: action => {
          if (currentRequest !== request) return
          currentRequest = null
          options.writeRequest(null)
          resolve(action)
        }
      }
      currentRequest = request
      options.writeRequest(request)
    })
  }

  /**
   * Returns true when the caller may continue (saved or discarded).
   * False means the user cancelled. `hasUnsaved` is asked after saving whether that was all.
   */
  async function confirmLeave(
    title = 'Unsaved changes',
    description = 'You have unsaved changes. Save them before continuing?',
    onSaveAll?: () => Promise<void>,
    allowSave = true,
    hasUnsaved = hasDirty
  ): Promise<boolean> {
    if (confirming) return false
    confirming = true
    try {
      while (true) {
        const action = await prompt(title, description, { allowSave })
        if (action === 'cancel') return false
        if (action === 'save') {
          await onSaveAll?.()
          // Save failed or new edits arrived — block the leave.
          return !hasUnsaved()
        }
        if ((await options.onDiscard?.()) !== false) return true
      }
    } finally {
      confirming = false
    }
  }

  function onBeforeUnload(event: BeforeUnloadEvent) {
    if (!hasDirty()) {
      return
    }
    event.preventDefault()
    event.returnValue = ''
  }

  if (getOwner() && typeof window !== 'undefined') {
    onSettled(() => {
      window.addEventListener('beforeunload', onBeforeUnload)
    })

    onCleanup(() => {
      window.removeEventListener('beforeunload', onBeforeUnload)
    })
  }

  return {
    hasDirty,
    requestNow: () => currentRequest,
    isConfirmingNow: () => confirming,
    confirmLeave,
    prompt
  }
}
