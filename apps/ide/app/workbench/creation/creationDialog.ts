import { createEffect } from '@solidjs/signals'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import type { NotificationSink } from '~/shell/notifications/notifications'
import type { ProjectOperation } from '~/project/projectOperation'
import { Cell } from '~/shared/cell'

/** The state of a dialog that creates files. */
export type CreationDialog<Request> = {
  /**
   * What to create. Kept after closing, because the window still shows the form while it fades out.
   */
  request(): Request | null
  isOpen(): boolean
  busy(): boolean
  error(): string | null
  close(): void
}

/** Manages a dialog that creates files in the project it was opened in. */
export function createCreationDialog<Request extends object, Code>(options: {
  /** Loads the code that creates the files. Also called when the dialog opens, to preload it. */
  load(): Promise<Code>
  /** The open project, as a signal. The dialog closes when the user switches projects. */
  project(): OpenedProject | null
  capture(): ProjectOperation | null
  failure(request: Request): { title: string; icon?: string }
  toast: NotificationSink
  created(): void
}) {
  const request = new Cell<Request | null>(null)
  /** Set while the dialog is open. */
  const target = new Cell<ProjectOperation | null>(null)
  const busy = new Cell(false)
  const error = new Cell<string | null>(null)
  const close = () => target.set(null)
  // The operation refers to all documents of its project.
  createEffect(options.project, project => {
    if (target.now && target.now.project !== project) close()
  })
  const shows = (shown: Request, operation: ProjectOperation) =>
    request.now === shown && target.now === operation && operation.isCurrent()
  return {
    request: () => request.value,
    isOpen: () => !!target.value && target.value.project === options.project(),
    busy: () => busy.value,
    error: () => error.value,
    close,
    /** Opens the dialog. Returns a function that tells whether it still shows this request. */
    show(next: Request) {
      const operation = options.capture()
      if (!operation) return null
      error.set(null)
      // Always a new object, because the window resets its form when the request changes.
      const shown = { ...next }
      request.set(shown)
      target.set(operation)
      // This is only a preload. `submit` calls `load` again and reports the failure.
      options.load().catch(() => {})
      return () => shows(shown, operation)
    },
    /** `create` writes the files and returns a function that opens them. */
    async submit(
      create: (
        code: Code,
        target: { request: Request; operation: ProjectOperation }
      ) => Promise<() => unknown>
    ) {
      const submitted = request.now
      const operation = target.now
      if (!submitted || !operation || busy.now) return
      const isShown = () => shows(submitted, operation)
      if (!isShown()) return close()
      busy.set(true)
      error.set(null)
      try {
        const code = await options.load()
        if (!isShown()) return
        const show = await create(code, { request: submitted, operation })
        operation.assertCurrent()
        options.created()
        if (isShown()) close()
        await operation.run(show)
      } catch (cause) {
        if (!operation.isCurrent()) return
        const description = cause instanceof Error ? cause.message : String(cause)
        if (request.now === submitted) error.set(description)
        options.toast.add({ ...options.failure(submitted), description, color: 'error' })
      } finally {
        busy.set(false)
      }
    }
  }
}
