import type {
  DraftCheck,
  DraftEdit,
  DraftKept,
  DraftPreference,
  LintDiagnostic
} from '@salplabs/protocol'
import type { ProjectDraft } from '@salplabs/ide-runtime/browser/drafts'
import { AuthoredPlanConflict } from '@salplabs/ide-core/workspace'
import type { AgentDiagnostic, AgentProject, AgentWorkspace } from './workspace'
import { changeEntry, type ChangeEntry } from './changeset'

/**
 * Every agent thread works in a draft: its changes lie beside the project until the user keeps
 * them. The draft itself lives in the Rust service; this wraps it as the workspace of one thread.
 */
export type AgentDraft = {
  readonly id: string
  readonly workspace: AgentWorkspace
  /** What other drafts are stacked on. */
  readonly stored?: ProjectDraft
  /** The files below this draft changed, so what it knows about them is old. */
  outdated?(): void
  /** Name the state a turn starts from. It is stored with the turn's first change. */
  beginTurn(checkpoint: string): void
  changes(): Promise<ChangeEntry[]>
  /** Only what this turn changed. */
  turnChanges(): Promise<ChangeEntry[]>
  check(): Promise<DraftCheck>
  /** Start with another draft's changes. */
  take(changes: readonly ChangeEntry[]): Promise<void>
  /** With `stay`, this draft holds on to what it hands over. */
  keep(paths?: readonly string[], prefer?: DraftPreference, stay?: boolean): Promise<DraftKept>
  discard(paths?: readonly string[]): Promise<void>
  /** Return to where a turn started; false when it changed nothing. */
  restore(checkpoint: string): Promise<boolean>
  /** Take over what commands changed in the draft's folder; false when nothing did. */
  takeFolder(): Promise<boolean>
}

export type AgentDraftHost = {
  /**
   * Opening is free; the draft is stored with its first change. With `over`, it starts from that
   * draft's files and is kept into it instead of the project.
   */
  open(threadId: string, title: string, over?: AgentDraft): AgentDraft
  /** Stored drafts, also those other tools made. `over` is the draft one is stacked on. */
  list(): Promise<readonly { id: string; title: string; files: number; over?: string }[]>
}

/** Draft names are snake_case; a thread's id without its dashes is one. */
export const draftIdOf = (threadId: string) => threadId.replace(/-/g, '').toLowerCase()

export type DraftWorkspaceOptions = {
  draft: ProjectDraft
  /** The project's own workspace, for everything that does not read or write files. */
  live: Omit<AgentProject, 'drafts'>
  /** Parts that need more than the draft's files, such as language analysis. */
  extend?: (workspace: AgentWorkspace) => Partial<AgentWorkspace>
  onChange?: () => void
}

function sameBytes(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (!a || !b) return a === b
  return a.length === b.length && a.every((byte, index) => byte === b[index])
}

export function agentDiagnostic(problem: LintDiagnostic): AgentDiagnostic {
  return {
    path: problem.path ?? '',
    line: problem.range ? problem.range.start.line + 1 : null,
    severity:
      problem.severity === 'error' ? 'error' : problem.severity === 'warning' ? 'warning' : 'info',
    message: problem.help ? `${problem.message} ${problem.help}` : problem.message,
    source: problem.rule
  }
}

const HANDED_OVER = 'handed-over'

export function createAgentDraft(options: DraftWorkspaceOptions): AgentDraft {
  const { draft, live } = options
  let checkpoint: string | null = null
  let turn: string | null = null
  /** Whether commands may work in the draft's folder; an earlier session may have made it. */
  let folder: boolean | undefined
  /** The changes as last read: files that are still the same need no second transfer. */
  let read = new Map<string, { revision: string; entry: ChangeEntry }>()
  /** What the last edit added, so its answer needs no second check. */
  let checked: DraftCheck | undefined
  // Reads of a check-then-write step must not interleave with another tool's write.
  let writes: Promise<unknown> = Promise.resolve()
  function write<T>(step: () => Promise<T>): Promise<T> {
    const running = writes.then(step)
    writes = running.catch(() => {})
    return running
  }
  /** Store the state the turn starts from, before its first change. */
  async function nameTurn() {
    if (checkpoint === null) return
    const name = checkpoint
    await draft.checkpoint(name)
    if (checkpoint === name) {
      checkpoint = null
      turn = name
    }
  }
  function changed(check?: DraftCheck) {
    checked = check
    options.onChange?.()
  }
  async function apply(edits: DraftEdit[], isCurrent?: () => boolean) {
    if (isCurrent && !isCurrent()) throw new Error('The project changed or the turn was stopped.')
    await nameTurn()
    checked = undefined
    const result = await draft.apply(edits, true)
    changed(result.check)
  }
  /** The draft's folder, once changes commands made there are the draft's. */
  async function syncFolder() {
    await nameTurn()
    const found = await draft.folder()
    folder = true
    if (found.taken.length) changed()
    return found
  }
  /** Whether commands changed files in the folder, where there is one. */
  async function takeFolder() {
    folder ??= await draft.hasFolder()
    return folder && (await syncFolder()).taken.length > 0
  }
  const writeBytes = (path: string, bytes: Uint8Array, expected?: Uint8Array | null) =>
    write(async () => {
      if (expected !== undefined && !sameBytes(await draft.readBytes(path), expected))
        throw new AuthoredPlanConflict(path)
      await apply([{ kind: 'writeBytes', path, contents: bytes }])
    })
  const files: AgentWorkspace = {
    ...live,
    // Reads the project's own files; `extend` may offer it on the draft.
    inspection: undefined,
    readText: path => draft.readText(path),
    readBytes: path => draft.readBytes(path),
    listDirectory: path => draft.list(path),
    listFiles: () => draft.files(),
    search: query =>
      draft.search({
        pattern: query.pattern,
        caseSensitive: query.caseSensitive,
        regex: true,
        includeGlobs: [...query.includeGlobs]
      }),
    writeText: (path, text, expected) =>
      write(() =>
        apply([
          {
            kind: 'write',
            path,
            text,
            ...(expected
              ? {
                  expected:
                    expected.source === null
                      ? { kind: 'missing' as const }
                      : { kind: 'text' as const, text: expected.source }
                }
              : {})
          }
        ])
      ),
    writeBytes: (path, bytes) =>
      write(async () => {
        if ((await draft.readBytes(path)) !== null)
          throw new Error(
            `File already exists: ${path}. Choose a new path to preserve the original.`
          )
        await apply([{ kind: 'writeBytes', path, contents: bytes }])
      }),
    writeImage: writeBytes,
    writeStructure: writeBytes,
    remove: path => write(() => apply([{ kind: 'delete', path }])),
    batch: {
      apply: (edits, isCurrent, guards) =>
        write(async () => {
          for (const guard of guards ?? [])
            if ((await draft.readText(guard.path)) !== guard.expectedSource)
              throw new AuthoredPlanConflict(guard.path)
          await apply(
            edits.map(edit => ({
              kind: 'write',
              path: edit.path,
              text: edit.source,
              expected:
                edit.expectedSource === null
                  ? { kind: 'missing' }
                  : { kind: 'text', text: edit.expectedSource }
            })),
            isCurrent
          )
        })
    },
    ...(live.features
      ? {
          features: {
            ...live.features,
            commit: (plan, commit) =>
              live.features!.commit(plan, {
                ...commit,
                write: operations =>
                  write(() =>
                    apply(
                      operations.map(({ path, content, bytes }) =>
                        bytes
                          ? { kind: 'writeBytes', path, contents: bytes }
                          : { kind: 'write', path, text: content ?? '' }
                      ),
                      commit?.isCurrent
                    )
                  )
              })
          }
        }
      : {}),
    async diagnostics() {
      return (await draft.lint()).diagnostics.map(agentDiagnostic)
    },
    async introduced(full = false) {
      const found = full || !checked ? await draft.check() : checked
      return found.introduced.map(agentDiagnostic)
    },
    async changedPaths() {
      return (await draft.changes()).map(({ path, binary, action }) => ({
        path,
        binary,
        deleted: action === 'deleted'
      }))
    },
    shellFolder: () => write(async () => (await syncFolder()).path),
    async build() {
      // Into the draft, gone with it: never over the packs the user is playing.
      const stats = await draft.build({
        profile: 'dev',
        targets: [`salp/.local/drafts/${draft.id}/build`]
      })
      const warnings = stats.warnings.length ? `\n${stats.warnings.join('\n')}` : ''
      return `Built ${stats.filesWritten} written, ${stats.filesRebuilt} rebuilt, ${stats.filesCached} cached.${warnings}`
    }
  }
  const workspace = { ...files, ...options.extend?.(files) }
  return {
    id: draft.id,
    workspace,
    stored: draft,
    outdated() {
      checked = undefined
      options.onChange?.()
    },
    beginTurn(name) {
      checkpoint = name
      turn = null
    },
    async changes() {
      const had = read
      const found = await draft.changes({
        contents: true,
        known: [...had].map(([path, { revision }]) => ({ path, revision }))
      })
      read = new Map(
        found.map(change => {
          const same = change.unchanged ? had.get(change.path) : undefined
          return [change.path, same ?? { revision: change.revision, entry: changeEntry(change) }]
        })
      )
      return [...read.values()].map(({ entry }) => entry)
    },
    // After the writes: the last command's changes may still be on their way.
    turnChanges: () =>
      write(async () =>
        turn ? (await draft.changes({ contents: true, since: turn })).map(changeEntry) : []
      ),
    check: () => draft.check(),
    take: changes =>
      write(async () => {
        await draft.apply(
          changes.map((change): DraftEdit => {
            const { path } = change
            if (change.deleted) return { kind: 'delete', path }
            return change.afterBytes
              ? { kind: 'writeBytes', path, contents: change.afterBytes }
              : { kind: 'write', path, text: change.after ?? '' }
          }),
          false
        )
        changed()
      }),
    keep: (paths, prefer, stay) =>
      write(async () => {
        if (stay) await draft.checkpoint(HANDED_OVER)
        try {
          return await draft.keep(paths, prefer)
        } finally {
          if (stay) await draft.restore(HANDED_OVER)
          // Kept files are the merged ones, and what lies below the draft has changed.
          changed()
        }
      }),
    discard: paths =>
      write(async () => {
        await draft.discard(paths)
        // The folder went with the draft.
        if (!paths) folder = undefined
        changed()
      }),
    takeFolder: async () => folder !== false && (await write(takeFolder)),
    restore: name =>
      write(async () => {
        const restored = await draft.restore(name)
        if (restored) changed()
        return restored
      })
  }
}
