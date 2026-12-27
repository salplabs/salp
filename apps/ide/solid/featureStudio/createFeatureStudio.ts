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
} from '~/shared/featurePlanning'
import { PIN_LIMIT } from '../../app/features/featureStudio/featurePins'
import type { CardGridScroll } from '@salpland/ui'
import {
  createBaseCatalog,
  listedBases,
  prunePins,
  readRecents,
  refersTo,
  rememberRecent,
  searchKinds,
  togglePin,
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
import type { FeatureStudioModel, FeatureStudioSnapshot } from './featureStudioContracts'

type FeatureStudioLayout = 'grid' | 'list'
type FeatureStudioPhase = 'browse' | 'configure' | 'success'

/** Filtering waits this long after the last keystroke. */
const SEARCH_DELAY = 150
/** The plan (files, issues, preview) follows the draft this long after the last edit. */
const PLAN_DELAY = 250
/** Matches per kind while searching every kind. */
export const SEARCH_PREVIEW = 12

const LAYOUT_KEY = 'salp.featureStudio.layout'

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
  overwrite: { plan: FeaturePlan; paths: readonly string[]; serial: number } | null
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

/** The project's pins once read; `ready` is false where pins cannot be kept. */
type PinState = {
  owner: string | null
  pins: FeatureBaseRef[]
  ready: boolean
}

/** A plan and the request it answers. */
type PlanEntry = { request: FeatureCreateRequest; result: FeaturePlanResult }

const planFailure = (cause: unknown): FeaturePlanResult => ({
  ok: false,
  issues: [{ field: 'base', message: cause instanceof Error ? cause.message : String(cause) }]
})

/** A base's key in lists, focus and recents. */
export const baseKey = (base: Pick<FeatureBase, 'source' | 'path'>) => `${base.source}:${base.path}`

export function createFeatureStudio(options: {
  model(): FeatureStudioModel
  state(): FeatureStudioSnapshot
}) {
  const state = options.state
  const commands = () => untrack(options.model).commands
  const [view, setView] = createStore<FeatureStudioView>({
    phase: 'browse',
    kind: untrack(() => state().kinds[0]?.id ?? 'entity'),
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
  const [pinState, setPinState] = createSignal<PinState>({ owner: null, pins: [], ready: false })
  /** Counts pin reads and changes; only the latest one's pins are kept. */
  let pinRead = 0
  /** The project revision the pins were last read at. */
  let pinRevision: string | number | null = null
  /** Scroll positions per list of the open project; a list comes back where it was left. */
  const scrolls = new Map<string, CardGridScroll>()
  let searchTimer: ReturnType<typeof setTimeout> | undefined
  let planTimer: ReturnType<typeof setTimeout> | undefined
  let confirmSerial = 0
  /** The project changed while busy: start over once the work is done. */
  let restartPending = false
  let disposed = false
  /** Cancels whatever the current create is waiting for. */
  onSettled(() => () => {
    disposed = true
    clearTimeout(searchTimer)
    clearTimeout(planTimer)
  })

  const busy = () => state().busy || submitting()
  const kinds = () => state().kinds
  const currentKind = (): FeatureKind | null =>
    kinds().find(entry => entry.id === view.kind) ?? null
  const vanillaReady = () => state().vanilla.state.status.kind === 'installed'
  const vanillaKey = (snapshot: FeatureStudioSnapshot) => {
    const status = snapshot.vanilla.state.status
    return status.kind === 'installed'
      ? `${status.version.edition}:${status.version.version}:${status.version.revision}`
      : null
  }
  const catalog = createBaseCatalog((kind, source, signal) =>
    commands().listBases(kind, source, signal)
  )
  // A new project starts over: its drafts and lists belong to the old one.
  createEffect(
    () => state().ownerKey,
    () => {
      catalog.clear()
      scrolls.clear()
      if (untrack(busy)) restartPending = true
      else untrack(() => restart(null))
    },
    { defer: true }
  )
  // A create in flight keeps its draft; the new project's start waits for it.
  createEffect(busy, isBusy => {
    if (isBusy || !restartPending) return
    restartPending = false
    restart(null)
  })
  function loadPins(owner: string | null, fresh: boolean) {
    const read = commands().readPins
    const serial = ++pinRead
    // Pins already shown stay while they are read again.
    if (!fresh) setPinState({ owner, pins: [], ready: false })
    if (!owner || !read) return
    read(owner).then(
      pins => {
        if (!disposed && serial === pinRead && untrack(state).ownerKey === owner)
          setPinState({ owner, pins, ready: true })
      },
      // Leave an unreadable file alone.
      () => {
        if (!disposed && serial === pinRead && untrack(state).ownerKey === owner)
          setPinState({ owner, pins: [], ready: false })
      }
    )
  }

  // Pins belong to the open project: read them when it changes, again on its
  // next activation when its storage could not be read yet, and again when
  // its files change, as a pull may have changed them.
  createEffect(
    () => `${state().ownerKey}\0${state().activation ?? ''}\0${state().revision}`,
    () => {
      const owner = untrack(state).ownerKey
      const revision = untrack(state).revision
      const current = untrack(pinState)
      const fresh = current.ready && current.owner === owner
      if (fresh && pinRevision === revision) return
      pinRevision = revision
      loadPins(owner, fresh)
    }
  )
  // "Create Entity…" shows the tab on a kind; an unsaved draft stays open.
  onSettled(() =>
    commands().onOpen(request => {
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
    update({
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
    })
    if (!kinds().some(entry => entry.id === view.kind)) update({ kind: kinds()[0]?.id ?? 'entity' })
  }

  const keys = (): BaseListKeys => ({
    owner: state().ownerKey,
    revision: state().revision,
    vanilla: vanillaKey(state())
  })
  const vanillaMissing = () => view.source === 'vanilla' && !vanillaReady()
  const searching = () => !!view.query.trim() && !view.narrowed

  /** What each listed array shows: its project, kind, and the sources it lists in full. */
  const origins = new WeakMap<
    readonly unknown[],
    BaseListKeys & { kind: string; source: FeatureBrowseSource }
  >()
  /** Every base of the current kind and source. */
  const bases = createMemo(() => {
    const kind = view.kind
    const source = view.source
    const listKeys = keys()
    if (vanillaMissing()) return [] as FeatureBase[]
    const controller = new AbortController()
    onCleanup(() => controller.abort())
    return catalog.list(kind, source, listKeys, controller.signal).then(list => {
      origins.set(list, { ...listKeys, kind, source })
      return list
    })
  })
  /** The current kind's bases matching the search. */
  const filtered = createMemo(() => filterFeatureBases(bases(), view.narrowed ? view.query : ''))
  const pins = () => {
    const current = pinState()
    return current.ready && current.owner === state().ownerKey ? current.pins : null
  }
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
   * Where the full list's scroll is remembered: its kind, source, layout and
   * narrowing, as of the list it shows.
   */
  const listKey = createMemo(() => {
    const list = bases()
    const origin = origins.get(list)
    const narrowing = view.narrowed ? view.query.trim() : ''
    return `${origin?.kind ?? view.kind}\0${origin?.source ?? view.source}\0${view.layout}\0${narrowing}`
  })
  /** The query each set of results answers. */
  const searchQueries = new WeakMap<readonly unknown[], string>()
  /** Matches across every kind while searching; each kind is listed once per revision. */
  const results = createMemo(() => {
    const query = view.query
    const source = view.source
    const listKeys = keys()
    if (!searching() || vanillaMissing()) return [] as KindMatches<FeatureKind>[]
    const controller = new AbortController()
    onCleanup(() => controller.abort())
    return searchKinds(catalog, untrack(kinds), source, listKeys, query, controller.signal).then(
      matches => {
        origins.set(matches, { ...listKeys, kind: '', source })
        for (const { kind, all } of matches)
          origins.set(all, { ...listKeys, kind: kind.id, source })
        searchQueries.set(matches, query.trim())
        return matches
      }
    )
  })
  /** Where search results' scroll is remembered, as of the results shown. */
  const resultsKey = createMemo(() => {
    const matches = results()
    return `search\0${origins.get(matches)?.source ?? view.source}\0${view.layout}\0${searchQueries.get(matches) ?? ''}`
  })

  /** Each click applies its requested state to the latest file, in click order. */
  function setPinned(base: FeatureBase, pinned: boolean) {
    const current = untrack(pinState)
    const owner = current.owner
    const updatePins = commands().updatePins
    if (!current.ready || !owner || owner !== untrack(state).ownerKey || !updatePins) return
    const list = untrack(() =>
      view.phase === 'browse' && searching()
        ? results().find(match => match.kind.id === base.kind)?.all
        : bases()
    )
    const origin = list && origins.get(list)
    function change(pins: FeatureBaseRef[]) {
      if (pins.some(pin => refersTo(pin, base)) === pinned) return null
      // Leave hidden pins alone unless adding this one needs space.
      if (pinned && pins.length >= PIN_LIMIT && list && origin && !disposed) {
        const latest = untrack(() => options.model().getSnapshot())
        if (
          origin.owner === owner &&
          latest.ownerKey === owner &&
          latest.revision === origin.revision &&
          vanillaKey(latest) === origin.vanilla
        ) {
          pins =
            prunePins(
              pins,
              origin.kind,
              origin.source === 'both' ? ['project', 'vanilla'] : [origin.source],
              list
            ) ?? pins
        }
      }
      return togglePin(pins, base)
    }
    const serial = ++pinRead
    updatePins(owner, change).then(
      pins => {
        if (!disposed && serial === pinRead && untrack(state).ownerKey === owner)
          setPinState({ owner, pins, ready: true })
      },
      cause => {
        console.error('[salp] Could not save pinned features', cause)
        // An earlier queued change may have succeeded.
        if (!disposed && serial === pinRead && untrack(state).ownerKey === owner)
          loadPins(owner, true)
      }
    )
  }

  /**
   * One read per input, shown twice: the UI reads it under `Loading` and
   * `Errored`; effects read the variant that settles to null on failure.
   */
  function shared<T>(
    read: () => Promise<T> | null,
    recover: (cause: unknown) => T | null = () => null
  ) {
    const holder = createMemo(() => {
      const promise = read()
      return { promise, safe: promise?.catch(recover) ?? null }
    })
    return {
      value: createMemo<T | null>(() => holder().promise),
      safe: createMemo<T | null>(() => holder().safe)
    }
  }

  /** The chosen base as the planner reads it. */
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
  const inspected = shared<FeatureInspection>(() => {
    const ref = baseRef()
    if (!ref) return null
    const controller = new AbortController()
    onCleanup(() => controller.abort())
    return commands().inspect(ref, controller.signal)
  })
  const inspection = inspected.value
  const [inspectionValue, setInspectionValue] = createSignal<FeatureInspection | null>(null)
  createEffect(inspected.safe, value => {
    setInspectionValue(value)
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
    const controller = new AbortController()
    onCleanup(() => controller.abort())
    const promise = commands().plan(next, controller.signal)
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
  const [planEntry, setPlanEntry] = createSignal<PlanEntry | null>(null)
  createEffect(
    () => planned()?.entry ?? null,
    value => {
      setPlanEntry(value)
    }
  )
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
    setDraft(startDraft(base, state().namespace))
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
    const owner = untrack(state).ownerKey
    const stillCurrent = () => !disposed && untrack(state).ownerKey === owner
    setSubmitting(true)
    update({ error: null })
    try {
      const created = await commands().create(plan, overwrite)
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
        overwrite: { plan: result.plan, paths: result.plan.conflicts, serial: ++confirmSerial }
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
    browse() {
      act.back()
    },
    /** Pin a base for this project, or unpin it. */
    setPinned,
    /** A list's scroll, remembered for this session. */
    rememberScroll(key: string, scroll: CardGridScroll) {
      scrolls.set(key, scroll)
    },
    openFile: (path: string) => commands().openFile(path),
    requestVanillaPacks: () => commands().requestVanillaPacks(),
    refreshVanillaPacks: () => commands().refreshVanillaPacks()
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
    thumbnailRevision: () => state().thumbnails ?? state().revision,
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
    commands
  }
}

export type FeatureStudio = ReturnType<typeof createFeatureStudio>
