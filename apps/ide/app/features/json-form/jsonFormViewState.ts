import type { FormIssueSeverity } from '@salpland/editor-json-form'

/** What the row of a problem shows, and which value it belongs to. */
interface SavedProblem {
  readonly pointer: string
  readonly message: string
  readonly severity: FormIssueSeverity
}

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
  /**
   * The first problems of the file. They have rows of their own, so without them everything below
   * would move when the language server has started.
   */
  readonly problems: readonly SavedProblem[]
}

const KEY = 'jsonForm'

const isProblem = (value: unknown): value is SavedProblem => {
  const { pointer, message, severity } = (value ?? {}) as Record<string, unknown>
  return (
    typeof pointer === 'string' &&
    typeof message === 'string' &&
    (severity === 'error' || severity === 'warning' || severity === 'info')
  )
}

const text = (value: unknown) => (typeof value === 'string' ? value : '')

export function jsonFormViewState(
  viewState: Record<string, unknown> | null | undefined
): JsonFormViewState {
  const { open, page, active, scroll, query, showAllOptional, showKeys, problems } = (viewState?.[
    KEY
  ] ?? {}) as Record<string, unknown>
  return {
    open: Array.isArray(open) ? open.filter(entry => typeof entry === 'string') : null,
    page: text(page),
    active: typeof active === 'string' ? active : null,
    scroll: Number.isFinite(scroll) ? (scroll as number) : 0,
    query: text(query),
    showAllOptional: showAllOptional === true,
    showKeys: showKeys === true,
    problems: Array.isArray(problems) ? problems.filter(isProblem) : []
  }
}

export function writeJsonFormViewState(
  viewState: Record<string, unknown>,
  state: JsonFormViewState
) {
  viewState[KEY] = state
}
