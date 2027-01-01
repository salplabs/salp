import { createSignal, untrack, type Accessor } from '@solidjs/signals'

type ExportedResource = {
  readonly revision: { readonly value: number }
  readonly dirty: { readonly value: boolean }
  hasUnsavedChanges?(): boolean
  /** The accepted state, which the signals above may not have published yet. */
  snapshot?(): { revision: number }
}

/** The last delivered export, and whether a save changed the project since. */
type ExportStatus = { at: number; outdated: boolean }

const revisionOf = (resource: ExportedResource) =>
  resource.snapshot?.().revision ?? resource.revision.value

/**
 * Follows the export itself rather than the last build, which can fail, be
 * cancelled or be cleared while the downloaded file stays what it was.
 */
export function useExportStatus(options: {
  /** What an export is made for; another project, profile or mode has none yet. */
  scope: Accessor<string | null>
  resources: { list(): ExportedResource[]; forPath(path: string): ExportedResource[] }
}) {
  const [last, setLast] = createSignal<(ExportStatus & { scope: string }) | null>(null)
  /** The open editors' revisions the last export contains. */
  let contained = new Map<ExportedResource, number>()
  /** Exports being made, which a save meanwhile makes outdated on delivery. */
  const running = new Set<{ contained: typeof contained; outdated: boolean }>()

  /** Whether an export with `revisions` already holds what was saved to `path`. */
  const holds = (revisions: typeof contained, path?: string) => {
    const saved = path ? options.resources.forPath(path) : []
    return (
      saved.length > 0 && saved.every(resource => revisions.get(resource) === revisionOf(resource))
    )
  }

  return {
    status: (): ExportStatus | null => {
      const current = last()
      return current && current.scope === options.scope() ? current : null
    },
    /**
     * An export starts from the project as it is now, with unsaved edits when
     * `unsaved`. Returns what to call when it was `delivered`, and when it ended.
     */
    start(unsaved: boolean) {
      const scope = untrack(options.scope)
      const export_ = {
        contained: new Map(
          options.resources
            .list()
            .filter(
              resource => unsaved || !(resource.hasUnsavedChanges?.() ?? resource.dirty.value)
            )
            .map(resource => [resource, revisionOf(resource)] as const)
        ),
        outdated: false
      }
      running.add(export_)
      return {
        delivered() {
          if (!scope) return
          contained = export_.contained
          setLast({ scope, at: Date.now(), outdated: export_.outdated })
        },
        end: () => void running.delete(export_)
      }
    },
    /** Project files changed; `path` when a single one was saved. */
    changed(path?: string) {
      for (const export_ of running) if (!holds(export_.contained, path)) export_.outdated = true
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
