export { LSPClient, WorkspaceMapping } from './client'
export type { Transport, LSPClientConfig, LSPClientExtension } from './client'
export { LSPRequestTimeoutError, LSPRequestCancelledError, isTransientLspError } from './errors'
export { LSPPlugin } from './plugin'
export { Workspace } from './workspace'
export type { WorkspaceFile } from './workspace'
export {
  serverCompletion,
  serverCompletionSource,
  completionEdits,
  requestsCompletionRetrigger,
  TRIGGER_SUGGEST_COMMAND
} from './completion'
export {
  applyLspSnippet,
  clearSnippetSessions,
  hasSnippetSession,
  nextSnippetStop,
  parseLspSnippet,
  prevSnippetStop,
  snippetSessions,
  type ParsedSnippet
} from './snippet'
export { hoverTooltips, hoverSections, lspTooltipSource } from './hover'
export type { HoverSection } from './hover'
export {
  decorateDocumentation,
  handleDocumentationClick,
  renderDocumentation
} from './documentation'
export type { DocumentationTheme, DocumentationSlot, DocumentationIconName } from './documentation'
export {
  signatureHelp,
  nextSignature,
  prevSignature,
  showSignatureHelp,
  closeSignatureHelp,
  signatureKeymap
} from './signature'
export {
  jumpToDefinition,
  jumpToDefinitionAt,
  jumpToDefinitionClick,
  jumpToDefinitionKeymap
} from './definition'
export { definitionTargets } from './definition'
export type { DefinitionResponse, DefinitionTarget } from './definition'
export { findReferences, closeReferencePanel, findReferencesKeymap } from './references'
export {
  serverDiagnostics,
  serverDiagnosticsAt,
  type ServerDiagnosticsOptions
} from './diagnostics'
export { serverFolding, foldingCapabilities } from './folding'
export {
  SALP_COMPLETION_TRIGGERS,
  SALP_COMPLETION_TYPING_DELAY_MS,
  shouldForceUnquotedJsonCompletion,
  createSalpLspCompletionSource,
  createSalpLspCompletion,
  salpExtraCompletions
} from './salpCompletion'
export {
  completionDocumentationPlaceholder,
  completionDocumentationSpace,
  positionCompletionDocumentation,
  salpTooltipSpace
} from './completionDocumentation'
export type {
  CompletionDocumentation,
  CompletionDocumentationPlaceholder
} from './completionDocumentation'

export { lspPanelHandlers } from './panelHandlers'
export type { LSPPanelHandlers, LSPMessage, ReferenceLocation } from './panelHandlers'
