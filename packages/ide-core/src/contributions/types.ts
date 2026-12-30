/** Opening policy is independent of UI surfaces and mounted editor instances. */
export type FileOpenTarget = {
  path: string
  fileType?: string | null
  behaviorPackRoot?: string
}

/** Feature contracts extend their opener options without adding domain fields here. */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface ContributedFileOpenOptions {}

export type FileOpenRequest = FileOpenTarget &
  ContributedFileOpenOptions & {
    /** `default` comes from a plain open gesture; `explicit` from "Open With". */
    intent: 'default' | 'explicit'
    /** Captured host activation; a lazy load must not open into a replacement workspace. */
    isCurrent?: () => boolean
    /** Related authored paths constrain contributed views to the selected editing context. */
    relatedPaths?: readonly string[]
    /** False confines existing-view reuse to the pane selected by the host. */
    reuseAcrossGroups?: boolean
    preview?: boolean
    split?: boolean
    /** The file in storage, which the host has started to read for this open. */
    readText?: () => Promise<string>
    beside?: { groupId: string; side: 'before' | 'after' }
  }

export type FileOpenerContribution<THost = unknown> = {
  id: string
  actionId: string
  label: string
  icon: string
  /** Optional shortcut on a supported source tab; the shell dispatches by opener ID. */
  sourceAction?: { id: string; title: string; category: string; keywords?: string[] }
  supports: (target: FileOpenTarget) => boolean
  /** Claims plain open gestures for matching targets; the first claiming opener wins. */
  opensByDefault?: (target: FileOpenTarget) => boolean
  open?: (request: FileOpenRequest, host: THost) => void | Promise<void>
}

export type IdeFeatureSettings = {
  label: string
  category: string
}
