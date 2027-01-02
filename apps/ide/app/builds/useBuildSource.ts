import { SerialQueue } from '@salplabs/task-queue'
import { StaleProjectOperation } from '~/project/projectOperation'
import { Cell } from '~/shared/cell'
import { onCleanup } from '@solidjs/signals'
import type {
  OpenedProject,
  ProjectSession,
  SessionConfiguration
} from '@salplabs/ide-runtime/protocol'

/** Changes held beside the project that builds can use in place of its files. */
export type TestedDraft = {
  id: string
  title: string
  /** Where the draft's files are now. */
  root(): Promise<string>
}

export type BuildSelection = {
  draft: TestedDraft | null
  session: ProjectSession
  isCurrent(): boolean
}

async function openDraftSession(
  root: string,
  configuration: SessionConfiguration
): Promise<ProjectSession> {
  const { openNativeProjectSession } = await import('@salplabs/ide-runtime/desktop')
  return openNativeProjectSession(root, { ...configuration, savedOnly: true, lazy: true })
}

/**
 * What builds use: the project, or one draft of it. The profile stays in charge of where builds
 * go, so a draft reaches the same game, server or device as the project.
 */
export function useBuildSource(options: {
  /** The profile and targets the project's own session builds with. */
  configuration: () => SessionConfiguration
  openSession?: typeof openDraftSession
}) {
  const open = options.openSession ?? openDraftSession
  const selected = new Cell<TestedDraft | null>(null)
  let opened: { root: string; key: string; session: ProjectSession } | null = null
  /** Asked for the next build only, with the profile it was asked for. */
  let once: { profile?: string; overwrite?: string[] } | null = null
  /** Builds and exports share one session, so they open, change and close it in turn. */
  const turns = new SerialQueue({ defer: true })

  async function close() {
    const closing = opened
    opened = null
    await closing?.session.dispose()
  }
  function closeInTurn() {
    once = null
    void turns
      .enqueue(close)
      .catch(cause => console.warn('[salp] Could not close the build session of a draft.', cause))
  }
  onCleanup(() => {
    selected.set(null)
    closeInTurn()
  })

  return {
    /** The selected draft, for what shows it. */
    current: () => selected.value,
    /** The selected draft, for commands: the signal follows a moment later. */
    selected: () => selected.now,
    /** Build `draft` from now on; without one, the project. */
    select(draft: TestedDraft | null) {
      const same = selected.now?.id === draft?.id
      selected.set(draft)
      if (!same) closeInTurn()
    },
    /** Resolve the draft's targets again, or let its next build replace packs. */
    configure({ profile, overwrite }: SessionConfiguration) {
      if (selected.now) once = { profile, overwrite }
    },
    async resolve(project: OpenedProject): Promise<BuildSelection> {
      // Retry root lookup behind any close queued by a change of draft.
      for (;;) {
        const draft = selected.now
        const isCurrent = () => selected.now === draft
        const selection = await turns.enqueue(async () => {
          if (!isCurrent()) return null
          if (!draft) return { draft, session: project.session, isCurrent }
          const root = await draft.root()
          if (!isCurrent()) return null
          const configuration = options.configuration()
          // Whatever becomes of this build, a later one doesn't repeat what was asked for it.
          const asked = once?.profile === configuration.profile ? once : null
          once = null
          const wanted = asked?.overwrite
            ? { ...configuration, overwrite: asked.overwrite }
            : configuration
          const key = JSON.stringify([configuration.profile, configuration.targets])
          if (opened?.root === root) {
            if (asked || opened.key !== key) {
              // Tried again by the next build if it fails.
              opened.key = ''
              await opened.session.configure(wanted)
              opened.key = key
            }
          } else {
            await close()
            if (!isCurrent()) throw new StaleProjectOperation()
            opened = { root, key, session: await open(root, wanted) }
          }
          if (!isCurrent()) throw new StaleProjectOperation()
          return { draft, session: opened.session, isCurrent }
        })
        if (selection) return selection
      }
    }
  }
}
