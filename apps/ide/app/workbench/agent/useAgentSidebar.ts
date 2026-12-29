import { createContext } from '@solidjs/signals'
import type { SidebarHost } from '~/shared/sidebarHost'
import type { ToolImageStore } from './toolImageStore'
import type { ThreadStore } from './threadStore'
import { splitPublication } from './agentState'
import type { AgentProject } from './workspace'
import {
  NEW_THREAD_KEY,
  createAgentSession,
  type AgentSession,
  type AgentTabBridge
} from './agentSession'

export { NEW_THREAD_KEY }

/** Solid-facing agent controller: session ops + memoized UI projections. */
export type AgentController = ReturnType<typeof createAgentController>

export const AgentControllerKey = createContext<AgentController | null>(null, 'AgentController')

/**
 * Wire {@link createAgentSession} into Solid signals for the sidebar / native agent UI.
 * Lifecycle gates, queues, review, and host sign-in live inside the session module.
 */
export function createAgentController(
  host: SidebarHost,
  bridge: AgentTabBridge,
  project: AgentProject,
  imageStore?: ToolImageStore,
  threadStore?: ThreadStore
) {
  const session: AgentSession = createAgentSession(host, bridge, project, imageStore, threadStore)
  const read = session.read
  const state = splitPublication(read)

  return {
    threads: () => state.threads,
    activeId: () => state.activeId,
    activateThread: session.activateThread,
    /** Whether the active thread runs. */
    running: () => state.running,
    hostError: () => state.hostError,
    nativeAgent: session.nativeAgent,
    signIn: session.signIn,
    submitSignInCode: session.submitSignInCode,
    modelChoices: session.modelChoices,
    modelEfforts: session.modelEfforts,
    answerQuestion: session.answerQuestion,
    canEdit: () => state.canEdit,
    description: () => state.description,
    draftOf: session.draftOf,
    setDraft: session.setDraft,
    setQuestionAnswers: session.setQuestionAnswers,
    attachFiles: session.attachFiles,
    mentionsOf: session.mentionsOf,
    setMentions: session.setMentions,
    setProvider: session.setProvider,
    setModel: session.setModel,
    setEffort: session.setEffort,
    toggleWebSearch: session.toggleWebSearch,
    toggleActiveFile: session.toggleActiveFile,
    captureSelection: session.captureSelection,
    clearSelection: session.clearSelection,
    openProjectFile: session.openProjectFile,
    openReview: session.openReview,
    fileIcon: session.fileIcon,
    setDefaultModel: session.setDefaultModel,
    setDefaultEffort: session.setDefaultEffort,
    openThread: session.openThread,
    newThread: session.newThread,
    deleteThread: session.deleteThread,
    undoText: () => state.undoText,
    undo: session.undo,
    archiveThread: session.archiveThread,
    unarchiveThread: session.unarchiveThread,
    togglePin: session.togglePin,
    snooze: session.snooze,
    wake: session.wake,
    resumeAtReset: session.resumeAtReset,
    forkThread: session.forkThread,
    sideChat: session.sideChat,
    blocksRemoval: session.blocksRemoval,
    openNextWaiting: session.openNextWaiting,
    refreshLimits: session.refreshLimits,
    listSkills: session.listSkills,
    beginRename: session.beginRename,
    commitRename: session.commitRename,
    cancelRename: session.cancelRename,
    submit: session.submit,
    summon: session.summon,
    openDesk: session.openDesk,
    clearDesk: session.clearDesk,
    showInPanel: session.showInPanel,
    useTake: session.useTake,
    closeTakes: session.closeTakes,
    requestSummon: session.requestSummon,
    settle: session.settle,
    showPane: session.showPane,
    paneVisible: session.paneVisible,
    stop: session.stop,
    changesets: () => state.changesets,
    reviewLoading: () => state.reviewLoading,
    reviewStorageError: () => state.reviewStorageError,
    threadStorageError: () => state.threadStorageError,
    retryStorage: session.retryStorage,
    changesetFor: session.changesetFor,
    acceptChanges: session.acceptChanges,
    rejectChanges: session.rejectChanges,
    recheckChanges: session.recheckChanges,
    testDraft: session.testDraft,
    /** The thread whose draft builds use. */
    testing: () => bridge.drafts?.shown() ?? null,
    stopTesting: () => bridge.drafts?.stop(),
    rewind: session.rewind,
    setMode: session.setMode,
    openSourceControl: session.openSourceControl,
    cancelSignIn: session.cancelSignIn,
    submitNow: session.submitNow,
    readAttachment: session.readAttachment,
    touchedPaths: () => state.touchedPaths,
    queuedEntriesOf: session.queuedEntriesOf,
    canSteer: session.canSteer,
    steer: session.steer,
    unqueue: session.unqueue,
    editQueued: session.editQueued,
    decidePermission: session.decidePermission,
    retry: session.retry,
    useSuggestion: session.useSuggestion,
    refreshStatus: session.refreshStatus,
    read,
    /** `read()`, field by field. */
    state,
    snapshot: session.snapshot,
    setRenameDraft: session.setRenameDraft,
    observeHostStatus: session.observeHostStatus,
    listProjectFiles: session.listProjectFiles
  }
}
