import { createTabId, type EditorTabBase } from '~/workbench/tabs/editorTabs'

/** One provider thread; the empty path distinguishes it from project source tabs. */
export interface AgentTab extends EditorTabBase {
  kind: 'agent'
  threadId: string
  path: ''
}

type AgentTabInput = {
  id?: string
  threadId: string
  title: string
}

export function createAgentTab(input: AgentTabInput): AgentTab {
  return {
    id: input.id ?? createTabId(),
    kind: 'agent',
    threadId: input.threadId,
    path: '',
    title: input.title,
    preview: false
  }
}

/** Preview of one file from a thread's pending changeset; the next review replaces it. */
export interface AgentReviewTab extends EditorTabBase {
  kind: 'agent-review'
  threadId: string
  /** Project path of the reviewed file. Tab `path` stays empty so it is not treated as a source tab. */
  file: string
  path: ''
}

export function agentReviewTitle(file: string): string {
  return `Review · ${file.split('/').pop() || file}`
}

export function createAgentReviewTab(input: { threadId: string; file: string }): AgentReviewTab {
  return {
    id: createTabId(),
    kind: 'agent-review',
    threadId: input.threadId,
    file: input.file,
    path: '',
    title: agentReviewTitle(input.file),
    preview: true
  }
}

declare module '~/workbench/tabs/editorTabs' {
  interface ContributedEditorTabs {
    agent: AgentTab
    'agent-review': AgentReviewTab
  }
}
