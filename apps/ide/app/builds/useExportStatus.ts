import { createSignal, untrack, type Accessor } from '@solidjs/signals'

type ExportedResource = {
  readonly revision: { readonly value: number }
  readonly dirty: { readonly value: boolean }
  hasUnsavedChangesNow?(): boolean
  /** The accepted state, which the signals above may not have published yet. */
  snapshot?(): { revision: number }
}

/** The last delivered export, and whether a save changed the project since. */
type DeliveredExport = { at: number; outdated: boolean }

const revisionOf = (resource: ExportedResource) =>
  resource.snapshot?.().revision ?? resource.revision.value

/** The export that is being made. */
type RunningExport = {
  scope: string | null
  /** The open editors' revisions it contains; empty until `takeProject`. */
  contained: Map<ExportedResource, number>
  /** Whether a save changed the project after `takeProject`. */
  outdated: boolean
}

export type ExportStatus = ReturnType<typeof useExportStatus>

/**
 * Follows the export itself rather than the last build, which can fail, be
 * cancelled or be cleared while the downloaded file stays what it was.
 */
export function useExportStatus(options: {
  /** What an export is made for; another project, profile or mode has none yet. */
  scope: Accessor<string | null>
  resources: { list(): ExportedResource[]; forPath(path: string): ExportedResource[] }
}) {
  const [last, setLast] = createSignal<(DeliveredExport & { scope: string }) | null>(null)
  const [busy, setBusy] = createSignal(false)
  /** The open editors' revisions the last export contains. */
  let contained = new Map<ExportedResource, number>()
  let running: RunningExport | null = null

  /** Whether an export with `revisions` already holds what was saved to `path`. */
  const holds = (revisions: typeof contained, path?: string) => {
    const saved = path ? options.resources.forPath(path) : []
    return (
      saved.length > 0 && saved.every(resource => revisions.get(resource) === revisionOf(resource))
    )
  }

  return {
    status: (): DeliveredExport | null => {
      const current = last()
      return current && current.scope === options.scope() ? current : null
    },
    /** Whether an export is being made, also while it still waits for saves. */
    busy,
    /** The same as `busy`, for commands that need the answer at once. */
    busyNow: () => running !== null,
    /** Starts an export. Only one can run, so this returns null while another one does. */
    start() {
      if (running) return null
      const export_: RunningExport = { scope: null, contained: new Map(), outdated: false }
      running = export_
      setBusy(true)
      return {
        /** The export contains the project as it is now, with unsaved edits when `unsaved`. */
        takeProject(unsaved: boolean) {
          export_.scope = untrack(options.scope)
          export_.outdated = false
          export_.contained = new Map(
            options.resources
              .list()
              .filter(
                resource => unsaved || !(resource.hasUnsavedChangesNow?.() ?? resource.dirty.value)
              )
              .map(resource => [resource, revisionOf(resource)] as const)
          )
        },
        delivered() {
          const { scope, outdated } = export_
          if (!scope) return
          contained = export_.contained
          setLast({ scope, at: Date.now(), outdated })
        },
        end() {
          running = null
          setBusy(false)
        }
      }
    },
    /** Project files changed; `path` when a single one was saved. */
    changed(path?: string) {
      if (running && !holds(running.contained, path)) running.outdated = true
      if (!holds(contained, path))
        setLast(current =>
          current && !current.outdated ? { ...current, outdated: true } : current
        )
    },
    /** Another project opened; changes made while this one is closed go unseen. */
    forget() {
      contained = new Map()
      setLast(null)
    }
  }
}
