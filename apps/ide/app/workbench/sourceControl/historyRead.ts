import {
  createDeferred,
  createSignal,
  getOwner,
  isPending,
  onCleanup,
  runWithOwner,
  until
} from '@solidjs/signals'
import type { GitHistoryEntry, ProjectGit } from '@salplabs/ide-runtime/protocol'
import type { SourceControlHost } from './sourceControlHost'
import type { SidebarProjectOperation } from '~/shell/sidebar/sidebarHost'

const HISTORY_PAGE = 50

type HistoryRequest = {
  project: object
  git: ProjectGit
  operation: SidebarProjectOperation
  limit: number
  waiter: AbortController
}
type HistoryPage = { entries: GitHistoryEntry[]; limit: number; hasMore: boolean }
type HistoryResult = { request: HistoryRequest | null; page: HistoryPage; error: string | null }
const emptyPage: HistoryPage = { entries: [], limit: HISTORY_PAGE, hasMore: false }
const emptyResult: HistoryResult = { request: null, page: emptyPage, error: null }

/** Native history read graph; Git mutations keep their separate command ownership. */
export function createScmHistory(
  host: Pick<SourceControlHost, 'git' | 'gitStatus' | 'captureProjectOperation'>
) {
  const owner = getOwner()!
  const [request, publishRequest] = createSignal<HistoryRequest | null>(null)
  let project: object = {}
  let disposed = false
  // Command admission is immediate even before the new request reaches the graph.
  let pending: HistoryRequest | null = null
  const current = (input: HistoryRequest | null): input is HistoryRequest =>
    !!input && !disposed && input.project === project && input.operation.isCurrent()

  const result = createDeferred<HistoryResult>(
    previous => {
      const input = request()
      if (!input) return emptyResult
      const page = previous?.request?.project === input.project ? previous.page : emptyPage
      onCleanup(() => input.waiter.abort())
      // Setup captures inputs; external IO starts outside the owned compute phase.
      return Promise.resolve()
        .then(async () => {
          if (!current(input) || input.waiter.signal.aborted) return emptyResult
          const entries = await input.operation.run(() =>
            input.git.history(undefined, input.limit + 1)
          )
          return {
            request: input,
            page: {
              entries: entries.slice(0, input.limit),
              limit: input.limit,
              hasMore: entries.length > input.limit
            },
            error: null
          }
        })
        .catch(cause => ({
          request: input,
          page,
          error: current(input) ? (cause instanceof Error ? cause.message : String(cause)) : null
        }))
    },
    { loadingValue: emptyResult }
  )

  function view(): HistoryResult {
    const accepted = result()
    return current(accepted.request) ? accepted : emptyResult
  }
  function loading(): boolean {
    const input = request()
    return current(input) && (isPending(result) || result().request !== input)
  }

  function clear() {
    pending?.waiter.abort()
    pending = null
    project = {}
    runWithOwner(null, () => publishRequest(null))
  }
  onCleanup(() => {
    disposed = true
    clear()
  })

  async function loadHistory(limit = view().page.limit): Promise<boolean> {
    if (disposed) return false
    const git = host.git,
      operation = host.captureProjectOperation()
    if (!git || !operation || !host.gitStatus?.supported) {
      clear()
      return false
    }
    pending?.waiter.abort()
    const input: HistoryRequest = { project, git, operation, limit, waiter: new AbortController() }
    pending = input
    runWithOwner(null, () => publishRequest(input))
    try {
      const answer = await runWithOwner(owner, () =>
        until(
          () => {
            if (request() !== input) return undefined
            const answer = result()
            return answer.request === input ? answer : undefined
          },
          { signal: input.waiter.signal }
        )
      )
      return current(input) && answer.error === null
    } catch (cause) {
      if (!input.waiter.signal.aborted) throw cause
      return false
    } finally {
      if (pending === input) pending = null
    }
  }
  async function loadMoreHistory() {
    const accepted = view()
    if (pending || !accepted.page.hasMore) return
    await loadHistory(accepted.page.limit + HISTORY_PAGE)
  }
  async function retryHistory() {
    const accepted = view()
    if (pending || accepted.error === null || !accepted.request) return
    await loadHistory(accepted.request.limit)
  }

  return {
    history: () => view().page.entries,
    historyLimit: () => view().page.limit,
    historyHasMore: () => view().page.hasMore,
    historyError: () => view().error,
    historyLoading: loading,
    snapshot: () => ({ historyLoading: current(pending), historyLimit: view().page.limit }),
    loadHistory,
    loadMoreHistory,
    retryHistory,
    clear
  }
}
