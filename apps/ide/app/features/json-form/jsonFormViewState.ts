/** What the Visual Editor finds again when its tab is opened the next time. */
export interface JsonFormViewState {
  /** The groups that are open, or null for a file that nobody has looked at yet. */
  readonly open: readonly string[] | null
  /** The group that a phone shows. */
  readonly page: string
  readonly active: string | null
  readonly scroll: number
  readonly query: string
  readonly showAllOptional: boolean
  readonly showKeys: boolean
}

const KEY = 'jsonForm'

const text = (value: unknown) => (typeof value === 'string' ? value : '')

export function jsonFormViewState(
  viewState: Record<string, unknown> | null | undefined
): JsonFormViewState {
  const { open, page, active, scroll, query, showAllOptional, showKeys } = (viewState?.[KEY] ??
    {}) as Record<string, unknown>
  return {
    open: Array.isArray(open) ? open.filter(entry => typeof entry === 'string') : null,
    page: text(page),
    active: typeof active === 'string' ? active : null,
    scroll: Number.isFinite(scroll) ? (scroll as number) : 0,
    query: text(query),
    showAllOptional: showAllOptional === true,
    showKeys: showKeys === true
  }
}

export function writeJsonFormViewState(
  viewState: Record<string, unknown>,
  state: JsonFormViewState
) {
  viewState[KEY] = state
}
