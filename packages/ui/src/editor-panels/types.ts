import type { JSX } from '@solidjs/web'
import type { EditorPanelDescriptor } from './model'
import type { EditorPanelLayoutSnapshot, EditorPanelCommands } from './model'
export type EditorPanelHostProps = {
  layout: EditorPanelLayoutSnapshot
  commands: EditorPanelCommands
  ariaLabel?: string
  class?: JSX.ClassValue
  /** Explicit width is useful for embedded hosts; otherwise the host measures itself. */
  width?: number
  /** The panel's content, kept while its descriptor changes: go by `panel.id` here. */
  renderPanel: (panel: EditorPanelDescriptor) => JSX.Element
  renderHeaderContent?: (panel: EditorPanelDescriptor) => JSX.Element
  renderHeaderBadge?: (panel: EditorPanelDescriptor) => JSX.Element
  renderHeaderActions?: (panel: EditorPanelDescriptor) => JSX.Element
  /**
   * Replaces the panel's label in its header, such as a PanelIdentity naming
   * what the panel is on; the label still names the panel for assistive technology.
   */
  renderHeaderTitle?: (panel: EditorPanelDescriptor) => JSX.Element
}
