/** What the editor can do on top of showing and editing text. Load it with the first editor. */
export { copyToClipboard, cutToClipboard, hasSelection, pasteFromClipboard } from './clipboard'
export { Search } from '../extensions/search'
export { escapeForSearch, type SearchQuery } from '../extensions/matcher'
export { SelectionMatches } from '../extensions/selectionMatches'
export { renderCode, renderLine } from './staticCode'
export { StickyLines } from '../extensions/stickyLines'
export { showDirectives } from '../extensions/directives'
export { reserveOverview } from './afterPaint'
