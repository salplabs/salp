import {
  createContext,
  createMemo,
  createRoot,
  createSignal,
  getOwner,
  isPending,
  latest,
  onCleanup,
  runWithOwner,
  until,
  untrack
} from '@solidjs/signals'

import type { FeatureViewResolver } from '@salplabs/ide-runtime/browser/shell'
import type { FeatureGroup } from '@salplabs/ide-runtime/protocol'
import {
  buildFeatureGroups,
  featuresAt,
  indexFeatures,
  type FeatureGroupView,
  type FeaturesByPath
} from '~/shared/featureGroups'
import type { FeatureTabEditorChoice } from './featureTabMenuTypes'
import type { IdeTab } from './ideTabs'

export type FeatureTabOpenScope = {
  /** Omit while admitting the first view of a new group. */
  anchorTabId?: string
  preferredTabId?: string
  /** Admit the view without selecting it until group adoption is complete. */
  activate?: boolean
  /** Explicit Open With choice, independently of any existing alternate view. */
  editorType?: string
}

type FeatureTabProjectOptions = {
  owner(): object | null
  /** Capture the canonical project/index activation before admitting an async read. */
  captureRequest?(): { owner: object; revision: string; isCurrent(): boolean } | null
  revision(): string
  ready(): boolean
  indexError(): string | null
  importsState(): 'not-built' | 'stale' | 'ready'
  packRoots(): Record<string, string>
  listGroups(): Promise<FeatureGroup[]>
  loadFeatureView?(): Promise<FeatureViewResolver>
  /** Selected members reserve navigation; background additions do not. */
  beginNavigation?(): () => boolean
  openFile(
    path: string,
    groupId: string,
    isCurrent?: () => boolean,
    relatedPaths?: readonly string[],
    scope?: FeatureTabOpenScope
  ): Promise<string | null>
  /** Workspace-wide views are only focused through an explicit picker action. */
  tabs?(): readonly IdeTab[]
  /** Navigation representation can include read-only assembly children without save ownership. */
  representedPaths?(tab: IdeTab): readonly string[]
  /** Synchronous cold catalog projection; must never read per-file source here. */
  editors?(path: string): readonly FeatureTabEditorChoice[]
  files?(): readonly string[]
  filesLoading?(): boolean
  filesError?(): string | null
  refreshFiles?(): Promise<void>
  isDirty(path: string): boolean
}

/** The same list each time, so that a new revision reaches nobody before someone asks for features. */
const NO_GROUPS: FeatureGroupView[] = []

/** Lazy native async graph shared by all editor groups in one project activation. */
export function useFeatureTabProject(options: FeatureTabProjectOptions) {
  return createRoot(stop => {
    const graphOwner = getOwner()!
    type Context = { owner: object | null; revision: string; ready: boolean; error: string | null }
    type Capture = NonNullable<ReturnType<NonNullable<FeatureTabProjectOptions['captureRequest']>>>
    type Request = { capture: Capture; abort: AbortController; promise: Promise<void> }
    type Reply = { request: Request | null; groups: FeatureGroupView[]; error: string | null }
    const sameContext = (a: Context, b: Context) =>
      a.owner === b.owner && a.revision === b.revision && a.ready === b.ready && a.error === b.error
    const context = createMemo<Context>(
      () => ({
        owner: options.owner(),
        revision: options.revision(),
        ready: options.ready(),
        error: options.indexError()
      }),
      { equals: sameContext }
    )
    const capture = (): Capture | null => {
      if (options.captureRequest) return options.captureRequest()
      const accepted = untrack(context)
      return accepted.owner && accepted.ready && !accepted.error
        ? {
            owner: accepted.owner,
            revision: accepted.revision,
            isCurrent: () =>
              untrack(
                () =>
                  options.owner() === accepted.owner &&
                  options.revision() === accepted.revision &&
                  options.ready() &&
                  !options.indexError()
              )
          }
        : null
    }
    const [missing, setMissing] = createSignal<{
      owner: object | null
      revision: string
      paths: Set<string>
    }>({ owner: null, revision: '', paths: new Set() })
    function recordMissing(path: string, absent: boolean) {
      const owner = untrack(context)
      const previous = untrack(missing)
      const sameContext = previous.owner === owner.owner && previous.revision === owner.revision
      // Successful checks normally change nothing. Avoid copying the growing
      // missing set and publishing a graph update for every admitted member.
      if (sameContext && previous.paths.has(path) === absent) return
      const paths = sameContext ? new Set(previous.paths) : new Set<string>()
      if (absent) paths.add(path)
      else paths.delete(path)
      runWithOwner(null, () => setMissing({ owner: owner.owner, revision: owner.revision, paths }))
    }
    const isMissing = (path: string) => {
      const owner = context(),
        value = missing()
      return (
        value.owner === owner.owner && value.revision === owner.revision && value.paths.has(path)
      )
    }
    let disposed = false
    let pending: Request | null = null
    let successful: { capture: Capture; groups: FeatureGroupView[] } | null = null
    let failure: { capture: Capture; message: string } | null = null
    const [requested, request] = createSignal<Request | null>(null)
    const empty = (): Reply => ({ request: null, groups: [], error: null })
    const current = (input: Request) =>
      !disposed && pending === input && !input.abort.signal.aborted && input.capture.isCurrent()
    const reply = createMemo<Reply>(
      () => {
        const input = requested(),
          owner = context()
        if (
          !input ||
          owner.owner !== input.capture.owner ||
          owner.revision !== input.capture.revision ||
          !owner.ready ||
          owner.error ||
          !current(input)
        )
          return empty()
        onCleanup(() => input.abort.abort())
        return Promise.resolve()
          .then(() =>
            current(input)
              ? runWithOwner(null, () =>
                  Promise.all([options.listGroups(), options.loadFeatureView?.()])
                )
              : null
          )
          .then(result => {
            if (!result || !current(input)) return empty()
            const [features, resolve] = result
            const groups = buildFeatureGroups(features, resolve)
            successful = { capture: input.capture, groups }
            failure = null
            return { request: input, groups, error: null }
          })
          .catch(cause => {
            if (!current(input)) return empty()
            const message = cause instanceof Error ? cause.message : String(cause)
            failure = { capture: input.capture, message }
            return { request: input, groups: [], error: message }
          })
      },
      { loadingValue: empty() }
    )
    const matches = (owner: Context, value: Capture) =>
      owner.owner === value.owner &&
      owner.revision === value.revision &&
      owner.ready &&
      !owner.error
    const readGroups = createMemo(() => {
      const owner = context()
      latest(reply)
      return successful && matches(owner, successful.capture) ? successful.groups : NO_GROUPS
    })
    // Built when someone asks, and once for each list: a lazy memo would forget it with each menu.
    let index: { groups: readonly FeatureGroupView[]; byPath: FeaturesByPath } | undefined
    const featuresByPath = () => {
      const groups = readGroups()
      if (index?.groups !== groups) index = { groups, byPath: indexFeatures(groups) }
      return index.byPath
    }
    const readLoading = createMemo(() => {
      const owner = latest(context),
        input = latest(requested)
      return (
        !!input &&
        matches(owner, input.capture) &&
        (isPending(reply) || latest(reply).request !== input)
      )
    })
    const readError = createMemo(() => {
      const owner = context()
      const result = latest(reply)
      return (
        owner.error ||
        (result.request && matches(owner, result.request.capture) ? result.error : null)
      )
    })
    function refresh(force = false): Promise<void> {
      const owner = capture()
      if (disposed || !owner) return Promise.resolve()
      if (
        !force &&
        pending?.capture.owner === owner.owner &&
        pending.capture.revision === owner.revision &&
        pending.capture.isCurrent()
      )
        return pending.promise
      if (
        !force &&
        successful?.capture.owner === owner.owner &&
        successful.capture.revision === owner.revision &&
        successful.capture.isCurrent()
      )
        return Promise.resolve()
      pending?.abort.abort()
      failure = null
      const input: Request = {
        capture: owner,
        abort: new AbortController(),
        promise: Promise.resolve()
      }
      pending = input
      runWithOwner(null, () => request(input))
      input.promise = runWithOwner(graphOwner, () =>
        until(() => (reply().request === input ? true : undefined), { signal: input.abort.signal })
      )
        .then(
          () => {},
          cause => {
            if (!input.abort.signal.aborted) throw cause
          }
        )
        .finally(() => {
          if (pending === input) pending = null
        })
      return input.promise
    }
    function dispose() {
      if (disposed) return
      disposed = true
      pending?.abort.abort()
      pending = null
      successful = null
      failure = null
      stop()
    }
    onCleanup(dispose)
    return {
      ...options,
      groups: [() => (disposed ? [] : readGroups())] as const,
      /** The features that a file belongs to, by its normalized path. */
      featuresAt: (path: string) => (disposed ? [] : featuresAt(featuresByPath(), path)),
      loading: [() => !disposed && readLoading()] as const,
      error: () => (disposed ? null : readError()),
      snapshot: () => ({
        groups: successful?.capture.isCurrent() ? successful.groups : [],
        loading: !!pending && pending.capture.isCurrent(),
        error: failure?.capture.isCurrent() ? failure.message : null
      }),
      isMissing,
      recordMissing,
      refresh,
      dispose
    }
  })
}
export type FeatureTabProject = ReturnType<typeof useFeatureTabProject>
export const FeatureTabProjectKey = createContext<FeatureTabProject | null>(
  null,
  'FeatureTabProject'
)
