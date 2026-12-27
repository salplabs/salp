import { createTabId, type IdeTabBase } from '~/workbench/editor/ideTabs'

/** One provider thread; the empty path distinguishes it from project source tabs. */
export interface IdeAgentTab extends IdeTabBase {
  kind: 'agent'
  threadId: string
  path: ''
}

type IdeAgentTabInput = {
  id?: string
  threadId: string
  title: string
}

export function createAgentTab(input: IdeAgentTabInput): IdeAgentTab {
  return {
    id: input.id ?? createTabId(),
    kind: 'agent',
    presentation: { icon: 'i-lucide-bot', primary: true },
    threadId: input.threadId,
    path: '',
    title: input.title,
    preview: false
  }
}

/** Preview of one file from a thread's pending changeset; the next review replaces it. */
export interface IdeAgentReviewTab extends IdeTabBase {
  kind: 'agent-review'
  threadId: string
  /** Project path of the reviewed file. Tab `path` stays empty so it is not treated as a source tab. */
  file: string
  path: ''
}

export function agentReviewTitle(file: string): string {
  return `Review · ${file.split('/').pop() || file}`
}

export function createAgentReviewTab(input: { threadId: string; file: string }): IdeAgentReviewTab {
  return {
    id: createTabId(),
    kind: 'agent-review',
    presentation: { icon: 'i-lucide-file-diff' },
    threadId: input.threadId,
    file: input.file,
    path: '',
    title: agentReviewTitle(input.file),
    preview: true
  }
}

declare module '~/workbench/editor/ideTabs' {
  interface ContributedEditorTabs {
    agent: IdeAgentTab
    'agent-review': IdeAgentReviewTab
  }
}
