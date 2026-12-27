/** Cold file-opener metadata; no UI or command closures cross the renderer boundary. */
export type FeatureTabEditorChoice = {
  id: string
  label: string
  icon?: string
  added?: boolean
  /** Canonical view kinds admitted by this opener; ownership is still path-specific. */
  editorKinds?: readonly string[]
  /** Exact current matching views when a feature declares multiple variants of one kind. */
  viewIds?: readonly string[]
}

/** Display metadata is supplied by the file-definition catalog and feature graph. */
export type FeatureTabMenuGroup = {
  id: string
  label: string
  description?: string
  icon?: string
  color?: string
  path?: string
  dirty?: boolean
}

export type FeatureTabMenuMember = {
  /** Exact canonical view when selecting an already open group member. */
  tabId?: string
  /** An existing view to focus without changing this group’s membership. */
  openedTabId?: string
  openedTabLabel?: string
  path: string
  label: string
  description?: string
  icon?: string
  color?: string
  dirty?: boolean
  current?: boolean
  added?: boolean
  unavailable?: boolean
  editors?: readonly FeatureTabEditorChoice[]
}

/** A repeated purpose becomes a folder; a single member remains a direct choice. */
export type FeatureTabMenuSection = {
  id: string
  label: string
  members: FeatureTabMenuMember[]
}
