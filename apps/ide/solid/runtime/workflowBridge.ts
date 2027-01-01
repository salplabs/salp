import { createMemo, onCleanup } from '@solidjs/signals'

import type { UnsavedAnswer, UnsavedQuestion } from '~/files/closing'
import type { WorkflowChoice, WorkflowRequest } from '../workflows/contracts'

/** `id` is another object for each dialog. */
type Unsaved = UnsavedQuestion & { readonly id: object; readonly isBusy: boolean }
/** `resolve` says whether the folder may become a project. */
type Setup = { name: string; packs: readonly string[]; resolve(create: boolean): void }
export type WorkflowSource = {
  unsaved(): Unsaved | null
  setup(): Setup | null
  /** The same for commands, before components have followed. */
  current(): { unsaved: Unsaved | null; setup: Setup | null }
  answer(choice: UnsavedAnswer): void | Promise<void>
  displayPath(path: string): string
}

/** Numbers the questions, so that an answer can't reach a later one. */
export function useWorkbenchWorkflows(source: WorkflowSource) {
  const ids = new WeakMap<object, number>()
  let serial = 0
  let disposed = false
  const idOf = (request: object) => {
    let id = ids.get(request)
    if (id === undefined) ids.set(request, (id = ++serial))
    return id
  }
  const requests = createMemo<WorkflowRequest[]>(() => {
    const unsaved = source.unsaved()
    const setup = source.setup()
    return [
      ...(unsaved
        ? [
            {
              id: idOf(unsaved.id),
              kind: 'unsaved' as const,
              title: unsaved.title,
              description: unsaved.description,
              allowSave: unsaved.allowSave,
              busy: unsaved.isBusy,
              files: [...unsaved.files.map(path => source.displayPath(path)), ...unsaved.drafts],
              staysOpen: !!unsaved.batch
            }
          ]
        : []),
      ...(setup
        ? [
            {
              id: idOf(setup),
              kind: 'setup' as const,
              title: `Set up “${setup.name}”?`,
              description:
                'This folder has packs but no config.json, which Salp needs to open it. Salp adds that file, and a .gitignore if there is none. Your pack files stay as they are.',
              allowSave: false,
              busy: false,
              files: [...setup.packs],
              staysOpen: false
            }
          ]
        : [])
    ]
  })
  function resolveWorkflow(requestId: number, choice: WorkflowChoice): void | Promise<void> {
    if (disposed) return
    const { unsaved, setup } = source.current()
    if (setup && idOf(setup) === requestId) {
      if (choice === 'create' || choice === 'cancel') setup.resolve(choice === 'create')
      return
    }
    if (!unsaved || unsaved.isBusy || idOf(unsaved.id) !== requestId || choice === 'create') return
    if (choice === 'save' && !unsaved.allowSave) return
    return source.answer(choice)
  }
  onCleanup(() => {
    disposed = true
  })
  return { requests, commands: { resolveWorkflow } }
}
