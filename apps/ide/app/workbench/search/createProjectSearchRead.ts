import {
  createDeferred,
  createMemo,
  createSignal,
  getOwner,
  isPending,
  onCleanup,
  runWithOwner,
  until
} from '@solidjs/signals'
import type { ProjectSearchMatch, ProjectSearchQuery } from '@salplabs/ide-runtime/protocol'
import type { ProjectOperation } from '~/project/projectOperation'

type Request = { operation: ProjectOperation; abort: AbortController }
type Intent =
  | { request: Request; kind: 'find'; query: ProjectSearchQuery }
  | { request: Request; kind: 'replace'; busy: boolean; error: string | null }
type Reply = { request: Request | null; matches: ProjectSearchMatch[]; error: string | null }
const emptyReply = (): Reply => ({ request: null, matches: [], error: null })
const emptyState = { loading: false, error: null, matches: [] as ProjectSearchMatch[] }

/** Search reads may lag independently; replacement remains an explicit document command. */
export function createProjectSearchRead(options: {
  capture(): ProjectOperation | null
  find(
    operation: ProjectOperation,
    query: ProjectSearchQuery,
    current: () => boolean
  ): Promise<ProjectSearchMatch[]>
}) {
  const owner = getOwner()
  let active = true
  let admitted: Request | null = null
  const [intent, setIntent] = createSignal<Intent | null>(null)
  const current = (request: Request) =>
    active && admitted === request && !request.abort.signal.aborted && request.operation.isCurrent()
  const sameActivation = (a: Request | null, b: Request) =>
    a?.operation.project === b.operation.project &&
    a.operation.controller === b.operation.controller &&
    a.operation.isCurrent()

  const reply = createDeferred<Reply>(
    previous => {
      const input = intent()
      if (!input || !current(input.request)) return emptyReply()
      if (input.kind === 'replace')
        return previous && sameActivation(previous.request, input.request) ? previous : emptyReply()
      const request = input.request
      onCleanup(() => request.abort.abort())
      // Defer external handle setup until outside the memo's compute phase, and
      // recheck intent so same-tick Clear/new queries cannot start obsolete I/O.
      return Promise.resolve()
        .then(async () => {
          if (!current(request)) return emptyReply()
          const matches = await options.find(request.operation, input.query, () => current(request))
          return current(request) ? { request, matches, error: null } : emptyReply()
        })
        .catch(cause =>
          current(request)
            ? {
                request,
                matches: [],
                error: cause instanceof Error ? cause.message : String(cause)
              }
            : emptyReply()
        )
    },
    { loadingValue: emptyReply() }
  )
  const state = createMemo(() => {
    const input = intent(),
      result = reply()
    if (!input || !active || !input.request.operation.isCurrent()) return emptyState
    return {
      loading:
        input.kind === 'replace'
          ? input.busy
          : isPending(reply) || result.request !== input.request,
      error:
        input.kind === 'replace'
          ? input.error
          : result.request === input.request
            ? result.error
            : null,
      matches: sameActivation(result.request, input.request) ? result.matches : emptyState.matches
    }
  })

  function admit(operation: ProjectOperation) {
    admitted?.abort.abort()
    const request = { operation, abort: new AbortController() }
    admitted = request
    return request
  }
  function publish(value: Intent | null) {
    // Commands publish their accepted intent independently of any caller action.
    runWithOwner(null, () => setIntent(value))
  }
  function clear() {
    admitted?.abort.abort()
    admitted = null
    if (active) publish(null)
  }
  onCleanup(() => {
    active = false
    admitted?.abort.abort()
    admitted = null
  })

  async function search(query: ProjectSearchQuery) {
    if (!active) return
    const operation = options.capture()
    if (!operation) return
    const request = admit(operation)
    publish({
      request,
      kind: 'find',
      query: {
        ...query,
        includeGlobs: query.includeGlobs?.slice(),
        excludeGlobs: query.excludeGlobs?.slice()
      }
    })
    await runWithOwner(owner, () =>
      until(() => reply().request === request, { signal: request.abort.signal })
    ).catch(cause => {
      if (!request.abort.signal.aborted) throw cause
    })
  }
  function beginReplacement(operation: ProjectOperation) {
    if (!active) return null
    const request = admit(operation)
    publish({ request, kind: 'replace', busy: true, error: null })
    return {
      current: () => current(request),
      finish(error: string | null) {
        if (current(request)) publish({ request, kind: 'replace', busy: false, error })
      }
    }
  }
  return { search, clear, beginReplacement, state: () => (active ? state() : emptyState) }
}
