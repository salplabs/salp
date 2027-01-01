import { createEffect, createMemo, onCleanup, untrack } from '@solidjs/signals'
import type { FileIconAppearance } from '@salplabs/ide-runtime/protocol'
import type { SidebarHost } from '~/shell/sidebar/sidebarHost'
import { sameContents } from '~/shared/publication'
import { createChanges } from './changes/changes'
import { createDeadlines } from './threads/deadlines'
import { createDeskPanel } from './deskPanel'
import { createDraftTest, type DraftTests } from './tools/draftTest'
import { createNextMessage, NEW_THREAD_KEY } from './threads/nextMessage'
import { readSkills } from './tools/projectGuides'
import { createProjectThreads } from './threads/projectThreads'
import { createProviders } from './providers'
import { createReview } from './changes/review'
import { createRuns } from './threads/runs'
import { createTeamwork } from './threads/teamwork'
import { createThreadActions } from './threads/threadActions'
import { createThreadHost } from './threads/threadHost'
import { createThreadRemoval } from './threads/threadRemoval'
import { createThreadStates } from './threads/threadStates'
import { createBrowserThreadStore, type ThreadStore } from './threads/threadStore'
import { createBrowserToolImageStore, type ToolImageStore } from './tools/toolImageStore'
import { createTurns } from './threads/turns'
import type { AgentProject } from './changes/workspace'

export type AgentTabBridge = {
  openThreadTab(threadId: string, title: string): void
  closeThreadTab(threadId: string): void
  retitleThreadTab(threadId: string, title: string): void
  /** Show one file of a thread's pending changes in the review tab. */
  openReviewTab?(threadId: string, path: string): void
  drafts?: DraftTests
}

export type AgentController = ReturnType<typeof createAgentController>

/**
 * The agents of the open project. This connects the modules that do the work: each owns its values
 * and is used directly, such as `agent.runs.stop(id)`.
 */
export function createAgentController(
  host: SidebarHost,
  bridge: AgentTabBridge,
  workspace: AgentProject,
  imageStore: ToolImageStore = createBrowserToolImageStore(),
  threadStore: ThreadStore = createBrowserThreadStore()
) {
  let active = true
  const providers = createProviders({
    shown: () => threads.activeNow()?.provider,
    answered() {
      turns.runQueued()
      team.startDue()
    }
  })
  const threads = createProjectThreads({
    store: threadStore,
    images: imageStore,
    conflictFound() {
      for (const id of runs.all.now.keys()) if (threads.conflicted(id)) runs.stop(id)
    },
    undone: () => team.startDue()
  })
  const next = createNextMessage({
    host,
    includeActiveFile: () => providers.defaults.now.includeActiveFile,
    accepts(id) {
      sync()
      return !!threads.project.now.key && (id === NEW_THREAD_KEY || !!threads.findNow(id))
    },
    sending: id => runs.findNow(id)?.sending?.id,
    typing: id => turns.warm(id)
  })
  const runs = createRuns({
    host,
    threads,
    next,
    steered: (id, relay) => team.steered(id, relay)
  })
  const changes = createChanges({
    drafts: workspace.drafts,
    threads,
    newThread: () => providers.defaults.now,
    running: runs.hasNow,
    // What became due while the project was closed has no timer any more.
    loaded: () => team.startDue()
  })
  const test = createDraftTest({ builds: bridge.drafts, threads, changes })
  const review = createReview({
    host,
    threads,
    changes,
    test,
    running: runs.hasNow,
    busy: runs.busyNow
  })
  const team = createTeamwork({
    threads,
    runs,
    changes,
    test,
    providers,
    submit: (...args) => turns.submit(...args),
    checkAndRepair: (...args) => turns.checkAndRepair(...args)
  })
  const turns = createTurns({
    host,
    workspace,
    providers,
    threads,
    next,
    changes,
    review,
    test,
    runs,
    team,
    agentsFor: (threadId, current) =>
      createThreadHost({
        threadId,
        current,
        providers,
        threads,
        next,
        runs,
        changes,
        team,
        turns
      }),
    sync,
    renamed: bridge.retitleThreadTab
  })
  const states = createThreadStates({ threads, runs, changes })
  const desk = createDeskPanel({ host, providers, threads, next, changes, runs, turns, sync })
  const actions = createThreadActions({
    providers,
    threads,
    next,
    changes,
    test,
    runs,
    states,
    submit: turns.submit,
    tabs: bridge,
    sync,
    openDesk: desk.summon,
    startDue: team.startDue
  })
  const removal = createThreadRemoval({
    drafts: workspace.drafts,
    threads,
    changes,
    runs,
    closeTab: bridge.closeThreadTab,
    open: actions.open,
    left(family) {
      test.follow(false, ...family.map(thread => thread.id))
      team.dropped(family)
    },
    restored: team.startDue
  })

  /** Leave the open project for the one the app has open now, or for none. */
  function openProject(key: string | undefined) {
    const left = threads.list.now
    threads.open(key)
    for (const part of [runs, test, team, changes, review, next]) part.clear()
    desk.show(null)
    for (const thread of left) bridge.closeThreadTab(thread.id)
    void changes.load()
  }
  /** An event of the app can come before the one that says another project is open. */
  function sync() {
    if (active && host.projectKey !== threads.project.now.key) openProject(host.projectKey)
  }

  threads.list.onChange = createDeadlines(actions.passDeadlines)

  async function retryStorage() {
    if (changes.error.now) {
      await changes.load(true)
      turns.runQueued()
    }
    // Retry unrelated writes even if loading drafts or checking conflicts failed.
    if (threads.saveError.now) void threads.save()
  }

  const shown = createMemo(
    () => [
      threads.activeId.value,
      desk.shownId.value,
      ...Object.keys(threads.visible.value),
      // Takes are compared by the picture each of them ended with.
      ...threads.list.value.filter(thread => thread.take && !thread.archivedAt).map(({ id }) => id)
    ],
    { equals: sameContents }
  )
  // A restored tab is on screen before its thread has loaded.
  createEffect(
    () => [shown(), changes.loading.value] as const,
    ([ids]) => {
      for (const id of ids) if (id) threads.showImages(id)
    }
  )

  openProject(host.projectKey)
  createEffect(
    () => host.projectKey,
    () => untrack(sync)
  )
  const unsubscribe = host.subscribeProjectChange?.(() => openProject(host.projectKey))
  onCleanup(() => {
    unsubscribe?.()
    openProject(undefined)
    active = false
  })

  return {
    providers,
    threads,
    next,
    runs,
    changes,
    review,
    test,
    turns,
    states,
    desk,
    actions,
    removal,
    /** Why the project's threads or their changes could not be loaded. */
    loadError: () => threads.conflict.value ?? changes.error.value,
    retryStorage,
    /** The project the agents work in, as far as the user picks something from it. */
    files: {
      canEdit: () => !!host.projectKey,
      activeName: () => host.activePath?.split('/').pop() ?? null,
      list: () => host.listProjectFiles(),
      open: (path: string) => void host.openFile(path),
      openSourceControl: () => host.showPane('sourceControl'),
      skills: () => readSkills(workspace),
      /** The file definition's icon, as the explorer shows it. */
      icon(path: string): FileIconAppearance | null {
        try {
          return host.resolveFileIcon?.(path) ?? null
        } catch {
          return null
        }
      }
    }
  }
}
