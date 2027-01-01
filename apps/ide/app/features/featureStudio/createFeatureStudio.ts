/**
 * Create Feature's view model: one UI store (phase, browsing, layout), one
 * draft object and what is derived from them. Components read `view`,
 * `draft` and the async reads, and change things only through `act`.
 */
import {
  createEffect,
  createMemo,
  createSignal,
  createStore,
  flush,
  latest,
  onCleanup,
  onSettled,
  untrack
} from 'solid-js'
import {
  filterFeatureBases,
  type CreatedFeature,
  type FeatureBase,
  type FeatureBaseRef,
  type FeatureBrowseSource,
  type FeatureCreateRequest,
  type FeatureFileChoice,
  type FeatureInspection,
  type FeatureKind,
  type FeaturePlan,
  type FeaturePlanResult,
  type FeatureSetting,
  type FeatureSettingValue
} from '~/project/featurePlanning'
import { createProjectPins } from './projectPins'
import type { CardGridScroll } from '@salplabs/ui'
import {
  createBaseCatalog,
  listedBases,
  readRecents,
  refersTo,
  rememberRecent,
  searchKinds,
  type BaseListKeys,
  type KindMatches
} from './featureCatalog'
import {
  addSetting,
  adoptSuggestion,
  chooseAllFiles,
  chooseFile,
  draftDirty,
  draftRequest,
  issuesByField,
  resetScope,
  resetSetting,
  setEverywhere,
  setScope,
  startDraft,
  type FeatureDraft
} from './featureDraft'
import type { FeatureStudioModel } from './featureStudio'

type FeatureStudioLayout = 'grid' | 'list'
type FeatureStudioPhase = 'browse' | 'configure' | 'success'

/** Filtering waits this long after the last keystroke. */
const SEARCH_DELAY = 150
/** The plan (files, issues, preview) follows the draft this long after the last edit. */
const PLAN_DELAY = 250
/** Matches per kind while searching every kind. */
export const SEARCH_PREVIEW = 12

const LAYOUT_KEY = 'salp.featureStudio.layout'

function readSignal() {
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  return controller.signal
}

function storedLayout(): FeatureStudioLayout {
  try {
    return globalThis.localStorage?.getItem(LAYOUT_KEY) === 'list' ? 'list' : 'grid'
  } catch {
    return 'grid'
  }
}

type FeatureStudioView = {
  phase: FeatureStudioPhase
  kind: string
  source: FeatureBrowseSource
  layout: FeatureStudioLayout
  /** What the search field shows; `query` follows it after a pause. */
  input: string
  query: string
  /** A kind was chosen in the rail since typing: results narrow to it. */
  narrowed: boolean
  /** Why the last create failed. */
  error: string | null
  /** Files a create would replace, waiting for the person to confirm. */
  overwrite: { plan: FeaturePlan; serial: number } | null
  /**
   * Leaving a draft with something typed, waiting for the person to confirm:
   * back to browsing, on `kind` when a kind was chosen; `restart` starts
   * browsing afresh, as a "Create Block…" request asks.
   */
  discard: { kind: string | null; serial: number; restart?: boolean } | null
  /** What the last create wrote, for the success view. */
  created: (CreatedFeature & { base: FeatureBase }) | null
  /** The card the person came from, to focus again when browsing. */
  returnTo: FeatureStudioReturn | null
}

/**
 * Which card opened Configure: its key and the collection that showed it,
 * `pinned`, `recent`, `all` or `search:<kind>`.
 */
type FeatureStudioReturn = { key: string; list: string }

/** A plan and the request it answers. */
type PlanEntry = { request: FeatureCreateRequest; result: FeaturePlanResult }

const planFailure = (cause: unknown): FeaturePlanResult => ({
  ok: false,
  issues: [{ field: 'base', message: cause instanceof Error ? cause.message : String(cause) }]
})

/** A base's key in lists, focus and recents. */
export const baseKey = (base: Pick<FeatureBase, 'source' | 'path'>) => `${base.source}:${base.path}`

export function createFeatureStudio(model: FeatureStudioModel) {
  const [view, setView] = createStore<FeatureStudioView>({
    phase: 'browse',
    kind: untrack(() => model.kinds()[0]?.id ?? 'entity'),
    source: 'both',
    layout: storedLayout(),
    input: '',
    query: '',
    narrowed: false,
    error: null,
    overwrite: null,
    discard: null,
    created: null,
    returnTo: null
  })
  const update = (patch: Partial<FeatureStudioView>) =>
    setView(current => {
      Object.assign(current, patch)
    })
  const [draft, setDraft] = createSignal<FeatureDraft | null>(null)
  const [submitting, setSubmitting] = createSignal(false)
  const [recents, setRecents] = createSignal<FeatureBaseRef[]>(readRecents())
  /** Scroll positions per list of the open project; a list comes back where it was left. */
  const scrolls = new Map<string, CardGridScroll>()
  let searchTimer: ReturnType<typeof setTimeout> | undefined
  let planTimer: ReturnType<typeof setTimeout> | undefined
  let confirmSerial = 0
  /** The project changed while busy: start over once the work is done. */
  let restartPending = false
  let disposed = false
  onSettled(() => () => {
    disposed = true
    clearTimeout(searchTimer)
    clearTimeout(planTimer)
  })

  const busy = () => model.busy() || submitting()
  const kinds = () => model.kinds()
  const currentKind = (): FeatureKind | null =>
    kinds().find(entry => entry.id === view.kind) ?? null
  const vanillaReady = () => model.vanillaPacks.state().status.kind === 'installed'
  const vanillaKey = () => {
    const { status } = model.vanillaPacks.state()
    return status.kind === 'installed'
      ? `${status.version.edition}:${status.version.version}:${status.version.revision}`
      : null
  }
  const catalog = createBaseCatalog(model.listBases)
  // A new project starts over: its drafts and lists belong to the old one.
  createEffect(
    () => model.ownerKey(),
    () => {
      catalog.clear()
      scrolls.clear()
      if (untrack(busy)) restartPending = true
      else restart(null)
    },
    { defer: true }
  )
  // A create in flight keeps its draft; the new project's start waits for it.
  createEffect(busy, isBusy => {
    if (isBusy || !restartPending) return
    restartPending = false
    restart(null)
  })
  // "Create Entity…" shows the tab on a kind; an unsaved draft stays open.
  onSettled(() =>
    model.onOpen(request => {
      if (disposed) return
      const known = request.kind && kinds().some(entry => entry.id === request.kind)
      const kind = known ? request.kind : null
      // A draft with anything typed asks first, then shows what was asked for.
      if (untrack(dirty)) update({ discard: { kind, serial: ++confirmSerial, restart: true } })
      else restart(kind)
    })
  )

  function restart(kind: string | null) {
    clearTimeout(searchTimer)
    setDraft(null)
    const ids = untrack(() => kinds().map(entry => entry.id))
    setView(view => {
      Object.assign(view, {
        phase: 'browse',
        input: '',
        query: '',
        narrowed: false,
        error: null,
        overwrite: null,
        discard: null,
        created: null,
        returnTo: null,
        ...(kind ? { kind } : {})
      } satisfies Partial<FeatureStudioView>)
      if (!ids.includes(view.kind)) view.kind = ids[0] ?? 'entity'
    })
  }

  const keys = (): BaseListKeys => ({
    owner: model.ownerKey(),
    revision: model.revision(),
    vanilla: vanillaKey()
  })
  const vanillaMissing = () => view.source === 'vanilla' && !vanillaReady()
  const searching = () => !!view.query.trim() && !view.narrowed

  // Keep the filters that produced the visible list while another list loads.
  const listing = createMemo(() => {
    const kind = view.kind
    const source = view.source
    const origin = { ...keys(), kind, source }
    if (vanillaMissing()) return { origin, list: [] as FeatureBase[] }
    return catalog.list(kind, source, origin, readSignal()).then(list => ({ origin, list }))
  })
  const bases = () => listing().list
  /** The current kind's bases matching the search. */
  const filtered = createMemo(() => filterFeatureBases(bases(), view.narrowed ? view.query : ''))
  const search = createMemo(() => {
    const query = view.query
    const source = view.source
    const origin = { ...keys(), source }
    if (!searching() || vanillaMissing())
      return { origin, query: '', matches: [] as KindMatches<FeatureKind>[] }
    return searchKinds(catalog, untrack(kinds), source, origin, query, readSignal()).then(
      matches => ({ origin, query: query.trim(), matches })
    )
  })
  const results = () => search().matches
  const resultsKey = createMemo(() => {
    const { origin, query } = search()
    return `search\0${origin.owner}\0${origin.source}\0${view.layout}\0${query}`
  })

  const { pins, setPinned } = createProjectPins(model, vanillaKey, base => {
    if (view.phase !== 'browse' || !searching()) return listing()
    const { origin, matches } = search()
    return {
      origin: { ...origin, kind: base.kind },
      list: matches.find(match => match.kind.id === base.kind)?.all
    }
  })
  /** Pinned bases of the kind that still exist, in pin order. */
  const pinned = createMemo(() => {
    const list = pins()
    return view.query.trim() || !list ? [] : listedBases(view.kind, list, bases())
  })
  const recent = createMemo(() => {
    if (view.query.trim()) return []
    const shown = pinned()
    return listedBases(view.kind, recents(), bases()).filter(base => !shown.includes(base))
  })
  /**
   * Where the full list's scroll is remembered: its project, kind, source,
   * layout and narrowing, as of the list it shows.
   */
  const listKey = createMemo(() => {
    const { owner, kind, source } = listing().origin
    const narrowing = view.narrowed ? view.query.trim() : ''
    return `${owner}\0${kind}\0${source}\0${view.layout}\0${narrowing}`
  })
  /** The base being configured; edits to the draft keep the same one. */
  const baseRef = createMemo<FeatureBaseRef | null>(
    () => {
      const current = draft()
      if (!current || view.phase === 'browse') return null
      return { kind: current.base.kind, source: current.base.source, path: current.base.path }
    },
    {
      equals: (a, b) =>
        a === b || (!!a && !!b && a.kind === b.kind && a.source === b.source && a.path === b.path)
    }
  )
  const inspected = createMemo(() => {
    const ref = baseRef()
    if (!ref) return null
    const promise = model.inspect(ref, readSignal())
    return { promise, safe: promise.catch(() => null) }
  })
  const inspection = createMemo(() => inspected()?.promise ?? null)
  const inspectedBase = createMemo<FeatureInspection | null>(() => inspected()?.safe ?? null, {
    loadingValue: null
  })
  const inspectionValue = () => latest(inspectedBase)
  createEffect(inspectedBase, value => {
    // The planner's suggestion accounts for identifiers the project already uses.
    const current = untrack(draft)
    if (
      value &&
      current &&
      current.base.path === value.base.path &&
      (current.suggested.identifier !== value.suggested.identifier ||
        current.suggested.name !== value.suggested.name)
    )
      setDraft(adoptSuggestion(current, value.suggested))
  })

  const request = createMemo<FeatureCreateRequest | null>(() => {
    const current = draft()
    if (!current) return null
    // Unnamed kinds (particles) take no name; until inspected, assume a name.
    return draftRequest(current, inspectionValue()?.named ?? true)
  })
  /** The request as of the last pause in editing. */
  const [settled, setSettled] = createSignal<FeatureCreateRequest | null>(null)
  createEffect(request, next => {
    clearTimeout(planTimer)
    if (!next || untrack(() => view.phase) === 'browse') return void setSettled(null)
    if (!untrack(settled)) return void setSettled(next)
    planTimer = setTimeout(() => setSettled(next), PLAN_DELAY)
  })
  /** The settled draft's plan: its files, conflicts and issues by field. */
  const planned = createMemo(() => {
    const next = settled()
    if (!next) return null
    const promise = model.plan(next, readSignal())
    const entry = promise.then(
      (result): PlanEntry => ({ request: next, result }),
      (cause): PlanEntry => ({ request: next, result: planFailure(cause) })
    )
    return { promise, entry }
  })
  const plan = createMemo<FeaturePlanResult | null>(() => planned()?.promise ?? null)
  /**
   * The latest settled plan with the request it answers, kept while the next
   * one is planned; Create reuses it only for that request.
   */
  const answered = createMemo<PlanEntry | null>(() => planned()?.entry ?? null, {
    loadingValue: null
  })
  const planEntry = () => latest(answered)
  const planValue = () => planEntry()?.result ?? null
  const issues = createMemo(() => {
    const value = planValue()
    return issuesByField(value && !value.ok ? value.issues : [])
  })
  /** Why Create is unavailable, or null when it can run. */
  const blocked = createMemo<string | null>(() => {
    if (busy()) return 'Creating…'
    if (!draft()) return 'Choose a feature to start from.'
    const first = [...issues().entries()][0]
    if (first) return first[1]
    return null
  })

  const replaceDraft = (next: (current: FeatureDraft) => FeatureDraft) => {
    if (busy()) return
    setDraft(current => (current ? next(current) : current))
  }

  /** Configure a copy of `base`; `list` is the collection whose card was pressed. */
  function choose(base: FeatureBase, list = untrack(() => view.returnTo?.list) ?? 'all') {
    if (busy()) return
    setRecents(rememberRecent(base))
    if (base.kind !== view.kind) update({ kind: base.kind })
    setDraft(startDraft(base, model.namespace()))
    setSettled(null)
    update({
      phase: 'configure',
      error: null,
      overwrite: null,
      returnTo: { key: baseKey(base), list }
    })
  }

  /** Write a plan, asking first when it replaces files. */
  async function write(plan: FeaturePlan, overwrite: boolean) {
    const base = untrack(draft)?.base
    if (!base) return
    const owner = untrack(model.ownerKey)
    const stillCurrent = () => !disposed && untrack(model.ownerKey) === owner
    setSubmitting(true)
    update({ error: null })
    try {
      const created = await model.create(plan, overwrite)
      if (!stillCurrent()) return
      catalog.clear()
      update({ phase: 'success', created: { ...created, base } })
    } catch (cause) {
      if (stillCurrent()) update({ error: cause instanceof Error ? cause.message : String(cause) })
    } finally {
      if (!disposed) setSubmitting(false)
    }
  }

  async function create() {
    const next = untrack(request)
    if (!next || busy()) return
    // The latest plan is reused when it answers this draft; else plan the draft now.
    const latest = untrack(planEntry)
    let result: FeaturePlanResult | null =
      latest?.request === next && latest.result.ok ? latest.result : null
    if (!result) {
      // Settle the draft now and wait for its plan, planned once: an edit
      // meanwhile plans the new draft and drops this one.
      clearTimeout(planTimer)
      if (untrack(settled) !== next) {
        setSettled(next)
        flush()
      }
      const pending = untrack(planned)?.entry
      if (!pending) return
      setSubmitting(true)
      let entry: PlanEntry
      try {
        entry = await pending
      } finally {
        if (!disposed) setSubmitting(false)
      }
      if (disposed || entry.request !== next || untrack(request) !== next) return
      result = entry.result
    }
    if (!result.ok) return
    if (result.plan.conflicts.length)
      return void update({
        overwrite: { plan: result.plan, serial: ++confirmSerial }
      })
    await write(result.plan, false)
  }

  const dirty = () => view.phase === 'configure' && draftDirty(draft())

  /** Back to browsing, on `kind` when one was chosen; the draft is dropped. */
  function leave(kind: string | null) {
    clearTimeout(planTimer)
    setDraft(null)
    setSettled(null)
    if (kind === null) update({ phase: 'browse', error: null, overwrite: null, created: null })
    else update({ narrowed: true, kind, phase: 'browse', returnTo: null })
  }

  /** Leave Configure, asking first when the draft has anything typed. */
  function leaveDraft(kind: string | null) {
    if (untrack(dirty)) update({ discard: { kind, serial: ++confirmSerial } })
    else leave(kind)
  }

  const act = {
    setKind(kind: string) {
      if (busy()) return
      if (view.phase === 'browse') {
        update({ narrowed: true })
        if (kind !== view.kind) update({ kind, returnTo: null })
        return
      }
      leaveDraft(kind)
    },
    /** Search text, applied after typing pauses; a new search spans every kind again. */
    search(text: string) {
      update({ input: text })
      clearTimeout(searchTimer)
      const apply = () => update({ query: text, narrowed: false })
      if (!text.trim()) apply()
      else searchTimer = setTimeout(apply, SEARCH_DELAY)
    },
    setSource(source: FeatureBrowseSource) {
      if (busy() || source === view.source) return
      update({ source })
    },
    setLayout(layout: FeatureStudioLayout) {
      update({ layout })
      try {
        globalThis.localStorage?.setItem(LAYOUT_KEY, layout)
      } catch {
        // A per-viewer convenience only.
      }
    },
    choose,
    /** Start from another variant of the same base, keeping what was typed. */
    chooseVariant(path: string) {
      replaceDraft(current => ({ ...current, base: { ...current.base, path } }))
    },
    /** Back to browsing; a draft with anything typed asks first. */
    back() {
      if (busy()) return
      leaveDraft(null)
    },
    /** The person's answer to dropping a draft with anything typed. */
    settleDiscard(confirmed: boolean) {
      const pending = untrack(() => view.discard)
      update({ discard: null })
      if (!pending || !confirmed || busy()) return
      if (pending.restart) restart(pending.kind)
      else leave(pending.kind)
    },
    setIdentifier: (identifier: string) => replaceDraft(current => ({ ...current, identifier })),
    setName: (name: string) => replaceDraft(current => ({ ...current, name })),
    setEverywhere: (setting: FeatureSetting, value: FeatureSettingValue) =>
      replaceDraft(current => setEverywhere(current, setting, value)),
    setScope: (setting: FeatureSetting, key: string, value: FeatureSettingValue) =>
      replaceDraft(current => setScope(current, setting, key, value)),
    resetSetting: (setting: FeatureSetting) =>
      replaceDraft(current => resetSetting(current, setting)),
    resetScope: (key: string) => replaceDraft(current => resetScope(current, key)),
    addSetting: (setting: FeatureSetting) => replaceDraft(current => addSetting(current, setting)),
    chooseFile: (path: string, choice: FeatureFileChoice) =>
      replaceDraft(current => chooseFile(current, path, choice)),
    chooseAllFiles: (choice: FeatureFileChoice) => {
      const files = untrack(inspectionValue)?.files ?? []
      replaceDraft(current => chooseAllFiles(current, files, choice))
    },
    create,
    /** The person's answer to replacing existing files. */
    async settleOverwrite(confirmed: boolean) {
      const pending = untrack(() => view.overwrite)
      update({ overwrite: null })
      if (pending && confirmed && !busy()) await write(pending.plan, true)
    },
    /** A new draft from the base the last create started from. */
    createAnother() {
      const base = untrack(() => view.created?.base)
      if (base) choose(base)
    },
    /** Pin a base for this project, or unpin it. */
    setPinned,
    /** A list's scroll, remembered for this session. */
    rememberScroll(key: string, scroll: CardGridScroll) {
      scrolls.set(key, scroll)
    },
    openFile: (path: string) => model.openFile(path),
    requestVanillaPacks: () => void model.vanillaPacks.request(),
    refreshVanillaPacks: () => void model.vanillaPacks.refresh()
  }

  return {
    /** Phase, browsing state, layout, the last error and the created feature. */
    view,
    /** The draft being configured; null while browsing. */
    draft,
    /** Kinds, the current kind and vanilla availability. */
    kinds,
    currentKind,
    browse: {
      bases,
      filtered,
      pinned,
      recent,
      results,
      searching,
      vanillaMissing,
      listKey,
      resultsKey,
      /** A list's remembered scroll, if it was shown this session. */
      scrollFor: (key: string) => scrolls.get(key)
    },
    /** Changes when thumbnails were dropped: shown ones ask again. */
    thumbnailRevision: () => model.thumbnails(),
    /** Whether this project keeps pins; null until they are read. */
    pinsReady: () => pins() !== null,
    isPinned: (base: FeatureBase) => !!pins()?.some(pin => refersTo(pin, base)),
    inspection,
    /** The settled draft's plan; `latestPlan` keeps the last one while planning again. */
    plan,
    latestPlan: planValue,
    issues,
    blocked,
    busy,
    /** A draft with anything typed: closing asks first. */
    dirty,
    act,
    model
  }
}

export type FeatureStudio = ReturnType<typeof createFeatureStudio>
