/** What the editor can do on top of showing and editing text. Load it with the first editor. */
export { copyToClipboard, cutToClipboard, hasSelection, pasteFromClipboard } from './clipboard'
export { Search } from './search'
export { escapeForSearch, type SearchQuery } from './matcher'
export { SelectionMatches } from './selectionMatches'
export { renderCode, renderLine } from './staticCode'
export { StickyLines } from './stickyLines'
export { showDirectives } from './directives'
