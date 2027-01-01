import type { FormCommand } from '@salplabs/editor-json-form/view'
import { createTabId, titleFromPath, type IdeTabBase } from '~/workbench/tabs/ideTabs'

export interface IdeJsonFormTab extends IdeTabBase {
  kind: 'json-form'
  path: string
  sourceDocument: true
}

type IdeJsonFormTabInput = {
  id?: string
  path: string
  title?: string
  preview?: boolean
}

export function createJsonFormTab(input: IdeJsonFormTabInput): IdeJsonFormTab {
  return {
    id: input.id ?? createTabId(),
    kind: 'json-form',
    path: input.path,
    sourceDocument: true,
    title: input.title ?? `Visual · ${titleFromPath(input.path)}`,
    preview: input.preview ?? false
  }
}

export type JsonFormCommandTarget = {
  runRowCommand?: (command: FormCommand) => void
  canRunRowCommand?: (command: FormCommand) => boolean
}

type JsonFormEditorCapabilities = JsonFormCommandTarget & {
  searchMode?: () => 'find' | 'replace' | null
  setSearch?: (mode: 'find' | 'replace' | null) => void
  canReplace?: () => boolean
  problemCount?: () => number
  /** Whether anything is worse than a warning. */
  hasErrors?: () => boolean
  nextProblem?: () => void
  /** The first problems, each with its place in words. */
  problems?: (count: number) => ReadonlyArray<{
    location: string
    message: string
    severity: string
  }>
  revealProblem?: (index: number) => void
  showAllOptional?: () => boolean
  toggleShowAllOptional?: () => void
  showKeys?: () => boolean
  toggleShowKeys?: () => void
  openSource?: () => void
  /** What a build does with the file, from the comment at its top. */
  build?: {
    isAvailable: () => boolean
    /** How many things are set. */
    count: () => number
    /** The comment has a mistake, so nobody knows what is set. */
    isUnreadable: () => boolean
    worstProblem: () => 'error' | 'warning' | null
    isOpen: () => boolean
    toggle: () => void
    /** A phone has the button at the bottom, not in the bar of the tab. */
    isAtBottom: () => boolean
  }
}

declare module '~/workbench/tabs/ideTabs' {
  interface ContributedEditorTabs {
    'json-form': IdeJsonFormTab
  }
}

declare module '~/workbench/editor/editorRegistry' {
  interface ContributedEditorCapabilities {
    jsonForm?: JsonFormEditorCapabilities
  }
}
