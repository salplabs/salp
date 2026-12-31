import {
  createEffect,
  createMemo,
  createSignal,
  createStore,
  onCleanup,
  onSettled,
  untrack
} from '@solidjs/signals'
import { particleSectionOfPointer, type ParticleSectionId } from '@salpland/editor-particle'
import {
  BEDROCK_MODEL_UNITS_PER_BLOCK,
  parseParticleDocument,
  type ParticleConfig
} from '@salpland/particle-renderer/core'
import { isVanillaResourcePath } from '@salpland/ide-runtime/vanilla-resource'
import type { LanguageServerConnection } from '@salpland/ide-runtime/browser'
import type { ParticleBounds, ParticleRuntime } from '@salpland/particle-renderer'
import { whenSettled } from '~/runtime/settled'
import { assetPathsMatch } from '~/shared/preview/assetStore'
import type { ParticlePreviewContext } from '~/shared/preview/previewContext'
import type { FooterHintApi } from '~/workbench/panels/footerHints'
import type { PreviewResource } from '~/workbench/resources/editorResources'
import type { FeatureRuntime } from '../../studio/runtime/featureRuntime'
import type { ParticleOnEntity } from '../particleContracts'
import type { ParticleEditorActionState } from '../particleActions'
import { particleEditorFooterHints } from '../particleFooterHints'
import type { LinkedFiles } from '~/workbench/editor/linkedFiles'
import { particlePanelDescriptors } from '../particlePanels'
import {
  copyParticlePreviewSettings,
  DEFAULT_PARTICLE_PREVIEW_SETTINGS,
  PARTICLE_PREVIEW_SETTINGS_VERSION,
  type ParticlePreviewSettings
} from '../types'
import { isParticleView, particleOpenSections, type ParticleView } from '../particleViews'
import { createParticleAssets } from './particleAssets'
import { createParticleDocument } from './particleDocument'
import { createParticleScenario } from './particleScenario'
import { createParticleStage } from './particleStage'
import { createParticleCurveGraph } from './particleCurveGraph'
import { createParticleTimeline } from './particleTimeline'
import { createParticleStageEntity } from './particleStageEntity'
import { createParticleUsers } from './particleUsers'
import { particleDuplicate } from '../particleDuplicate'
import type { EffectFiring, ParticleUser } from '../../shared/effectFirings'
import { covering, createParticleParts } from './particleParts'
import { createParticleTraces, type ParticleTraces } from './particleTraces'
import { createParticleTransport } from './particleTransport'
import { createQuietRevision } from './quietRevision'

export type ParticleStudioProps = {
  path: string
  readonly?: boolean
  /**
   * The entity another studio opened this effect from. Not named `on…`: the
   * feature layer turns such props into event callbacks.
   */
  testEntity?: ParticleOnEntity | null
  context: ParticlePreviewContext | null
  previewResource: PreviewResource<ParticleRuntime>
  /** Opens the files of effects this one starts. */
  links?: Pick<LinkedFiles, 'open' | 'opened' | 'flush'> | null
  actionState?: unknown
  lspConnection?: LanguageServerConnection | null
  lspUri?: string | null
  footerHints?: FooterHintApi | null
}

type ViewState = {
  view?: unknown
  sections?: unknown
  projection?: 'perspective' | 'orthographic'
  cameraView?: ParticleEditorActionState['cameraView']
  playing?: boolean
  time?: number
  previewSettings?: ParticlePreviewSettings
  previewSettingsVersion?: number
  camera?: { path: string }
  framed?: FramedStage
}

/** What was on the stage when the camera was last framed. */
type FramedStage = {
  movement: string
  shown: string | null
  linkedBounds: boolean
  /** The chosen entity when the tab was left, even if it was not shown. */
  entity?: string | null
}

type ParticleProblem = {
  id: string
  severity: 'error' | 'warning' | 'info'
  message: string
  location?: string
  /** Where to fix it; the Recipe marks this section. */
  section?: ParticleSectionId
  /** The event it is about, for problems inside Events. */
  event?: string
}

/**
 * Particle Studio's composition root. It owns what is open and the session
 * state, and wires the parts: the document (reading and editing the effect),
 * the transport (playback and both clocks), the stage (guides and picking),
 * the scenario, assets (texture, sprites, templates) and the timeline.
 */
export function createParticleStudio(
  props: ParticleStudioProps,
  emit: (name: string, ...args: unknown[]) => void,
  features: FeatureRuntime
) {
  const actionState = createMemo(
    () => props.actionState as ParticleEditorActionState | null | undefined
  )
  // A session that never recorded playback is a fresh open: play right away.
  const stored = (features.viewState() ?? null) as ViewState | null
  const savedPlayback = stored && ('playing' in stored || 'time' in stored) ? stored : null
  const initialPlayback = savedPlayback
    ? { playing: savedPlayback.playing === true, time: Number(savedPlayback.time ?? 0) }
    : { playing: actionState()?.playing ?? true, time: actionState()?.time ?? 0 }

  /** Known once the parts were read; the panel layout exists before them. */
  const linked = createSignal(false)
  const panelDescriptors = createMemo(() => particlePanelDescriptors(linked[0]()))
  const layout = features.panels(panelDescriptors, actionState()?.panels ?? null, {
    onChange: () => {
      saveSession()
      scheduleEmitState()
    }
  })
  const view = createSignal<ParticleView>(isParticleView(stored?.view) ? stored.view : 'recipe')
  const [openSections, setOpenSections] = createStore(particleOpenSections(stored?.sections))
  /** The event whose actions the Events section shows. */
  const openEvent = createSignal<string | null>(null)
  const curvesOpen = createSignal(false)
  const usersOpen = createSignal(false)
  /** The particle picked on the stage, by birth order. */
  const picked = createSignal<number | null>(null)
  const loading = createSignal(true)
  const [previewSettings, setPreviewSettings] = createStore<ParticlePreviewSettings>(
    copyParticlePreviewSettings(DEFAULT_PARTICLE_PREVIEW_SETTINGS)
  )

  /** The linked effect whose recipe is shown; `null` for the open file. */
  const part = createSignal<string | null>(null)
  const partPath = () => part[0]() ?? props.path
  const readOnly = () => {
    const path = part[0]()
    return path === null ? !!props.readonly : isVanillaResourcePath(path)
  }
  /** Linked effects left out on the stage; a solo leaves out everything else. */
  const [muted, setMuted] = createStore<Record<string, boolean>>({})
  const solo = createSignal<string | null>(null)
  const isShown = (path: string) => {
    // An edit can unlink the soloed or muted effect, and with it the button to undo that.
    if (!linked[0]()) return true
    const alone = solo[0]()
    return alone !== null && parts.list().some(entry => entry.path === alone)
      ? alone === path
      : !muted[path]
  }

  // The open file keeps playing whichever recipe is shown.
  const rootSource = createMemo(() => {
    const value = features.document()?.parsed.value
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  })
  const rootConfig = createMemo<ParticleConfig | null>(() => {
    const source = rootSource()
    if (!source) return null
    try {
      return parseParticleDocument({ path: props.path, source })
    } catch {
      return null
    }
  })
  const partDocument = createMemo(() => {
    const path = part[0]()
    return path === null ? features.document() : props.links?.open(path)
  })

  const document = createParticleDocument({
    path: partPath,
    readonly: readOnly,
    resource: partDocument,
    onCommitted: async () => {
      await assets.refreshTexturePath()
      emitState()
    }
  })
  const entity = createParticleStageEntity({
    context: () => props.context,
    settings: previewSettings
  })
  const rootTraces = createParticleTraces({
    locator: entity.locator,
    path: () => props.path,
    source: rootSource,
    config: rootConfig,
    settings: previewSettings,
    picked: () => (part[0]() === null ? picked[0]() : null)
  })
  const parts = createParticleParts({
    context: () => props.context,
    path: () => props.path,
    source: rootSource,
    links: () => props.links ?? null,
    settings: previewSettings,
    locator: entity.locator,
    trace: rootTraces.effect
  })
  const partRun = () => {
    const path = part[0]()
    return path === null ? null : parts.run(path)
  }
  const partTraces = createParticleTraces({
    locator: entity.locator,
    path: partPath,
    source: () => (part[0]() === null ? null : document.parsed()),
    config: () => (part[0]() === null ? null : document.config()),
    settings: previewSettings,
    picked: () => (part[0]() === null ? null : picked[0]()),
    fired: partRun
  })
  const shownTraces = () => (part[0]() === null ? rootTraces : partTraces)
  /** What the effect whose recipe is shown does over time. */
  const traces: ParticleTraces = {
    effect: () => shownTraces().effect(),
    life: () => shownTraces().life(),
    endsAt: () => shownTraces().endsAt(),
    settled: () => shownTraces().settled()
  }
  /** When everything a one-shot effect leads to is over. */
  const endsAt = () => {
    const end = rootTraces.endsAt()
    return end === null ? null : Math.max(end, parts.lastEnd())
  }
  const transport = createParticleTransport({
    previewSettings,
    setPreviewSettings,
    life: traces.life,
    picked: () => picked[0]() !== null,
    part: partRun,
    initial: initialPlayback,
    emitState: patch => emitState(patch),
    saveSession: () => saveSession()
  })
  const assets = createParticleAssets({
    path: partPath,
    context: () => props.context,
    document,
    transport
  })
  const scenario = createParticleScenario({
    document,
    features,
    context: () => props.context,
    settings: previewSettings,
    setSettings: setPreviewSettings
  })
  const users = createParticleUsers({
    context: () => props.context,
    identifier: () => document.effect()?.identifier ?? null
  })
  /** Test the effect on an entity, where the entity fires it; null takes the entity away. */
  function testOn(next: ParticleOnEntity | null) {
    setPreviewSettings(draft => {
      draft.entity = next && { ...next }
      draft.parentMode = !next ? 'world' : next.locator ? 'locator' : 'entity'
    })
  }
  const stage = createParticleStage({
    document,
    open: openSections,
    settings: previewSettings,
    readonly: readOnly
  })
  const curves = createParticleCurveGraph({
    document,
    transport,
    traces,
    readOnly
  })
  const timeline = createParticleTimeline({
    document,
    transport,
    traces,
    reveal(section, lane) {
      reveal(section)
      // The graph editor opens on the lane picked last.
      curves.reveal({ lane })
    }
  })
  /** A linked effect starts anywhere; its shape is drawn only where the emitter stands. */
  const guides = () => {
    const path = part[0]()
    return path === null || parts.list().some(entry => entry.path === path && entry.atEmitter)
      ? stage.guides()
      : null
  }
  const rootName = () => {
    const effect = rootSource()?.particle_effect as
      | { description?: { identifier?: unknown } }
      | undefined
    const identifier = effect?.description?.identifier
    return typeof identifier === 'string' ? identifier.replace(/^[^:]+:/, '') : null
  }
  const hasHandles = createMemo(() => (stage.guides()?.editable.length ?? 0) > 0)
  const footerHints = features.footerHints(
    () => props.footerHints,
    () =>
      particleEditorFooterHints({
        playing: transport.playing[0](),
        picked: picked[0]() !== null,
        handles: hasHandles()
      })
  )

  /** Every problem in one list: source, fields, events and the renderer. */
  const problems = createMemo<ParticleProblem[]>(() => {
    const list: ParticleProblem[] = []
    const sourceError = document.sourceError()
    if (sourceError) list.push({ id: 'source', severity: 'error', message: sourceError })
    const editError = document.editError()
    if (editError) list.push({ id: 'edit', severity: 'error', message: editError })
    for (const [pointer, message] of Object.entries(document.errors))
      list.push({
        id: `field:${pointer}`,
        severity: 'error',
        message,
        location: pointer,
        section: particleSectionOfPointer(pointer) ?? undefined
      })
    for (const event of document.effect()?.events ?? [])
      if (!event.defined)
        list.push({
          id: `event:${event.name}`,
          severity: 'warning',
          message: `“${event.name}” is triggered but never defined.`,
          section: 'events',
          event: event.name
        })
    for (const [index, entry] of transport.diagnostics().entries()) {
      // The other effects' problems show on their parts.
      if (entry.path && !assetPathsMatch(entry.path, partPath())) continue
      list.push({
        id: `runtime:${index}:${entry.code}`,
        severity:
          entry.severity === 'error' ? 'error' : entry.severity === 'warning' ? 'warning' : 'info',
        message: entry.message,
        location: entry.component,
        section: entry.code.startsWith('texture')
          ? 'look'
          : (particleSectionOfPointer(`/particle_effect/components/${entry.component ?? ''}`) ??
            undefined)
      })
    }
    return list
  })
  const problemCount = createMemo(
    () => problems().filter(problem => problem.severity !== 'info').length
  )
  function problemsAt(section: ParticleSectionId) {
    return problems().filter(problem => problem.section === section)
  }

  createEffect(
    () => [loading[0](), view[0](), { ...openSections }] as const,
    () =>
      untrack(() => {
        saveSession()
        emitState()
      }),
    { defer: true }
  )
  function showPanel(id: 'recipe' | 'timeline') {
    layout.setOpen(id, true)
    layout.setCollapsed(id, false)
  }
  function show(next: ParticleView) {
    view[1](next)
    showPanel('recipe')
  }
  function setSectionOpen(section: ParticleSectionId, open: boolean) {
    setOpenSections(draft => {
      draft[section] = open
    })
  }
  /** Show a section of the Recipe, and an event inside it. */
  function reveal(section: ParticleSectionId, event?: string) {
    if (event !== undefined) openEvent[1](event)
    setSectionOpen(section, true)
    show('recipe')
  }

  /** Open one curve in the graph editor, or in the Recipe when it has no plain keys. */
  function showCurve(key: string) {
    if (curves.reveal({ curve: key }) && curves.graph.keys.length) {
      curves.open[1](true)
      return showPanel('timeline')
    }
    curvesOpen[1](true)
    show('recipe')
    void whenSettled().then(() => {
      for (const element of globalThis.document.querySelectorAll('[data-particle-curve]'))
        if (element.getAttribute('data-particle-curve') === key)
          element.scrollIntoView({ block: 'nearest' })
    })
  }

  /** Show the recipe of an effect this one starts, or of the open file again. */
  let selection = 0
  async function selectPart(id: string) {
    const token = ++selection
    const target = parts.list().find(entry => entry.id === id)
    if (!target?.path) return
    const next = target.depth === 0 ? null : target.path
    if (next !== null) {
      const resource = props.links?.open(next)
      if (!resource) return
      try {
        await resource.flush()
        if (!resource.snapshot().source && props.context)
          await resource.load(await props.context.readText(next), true)
      } catch (error) {
        document.setEditError(error instanceof Error ? error.message : String(error))
        return
      }
    }
    if (token !== selection) return
    document.invalidate()
    timeline.pick[1](null)
    picked[1](null)
    openEvent[1](null)
    part[1](next)
    show('recipe')
    await whenSettled()
    await assets.refreshTexturePath()
    emitState()
  }
  /** Whether a part has something wrong, wherever its recipe is. */
  const partProblem = (path: string | null) =>
    path === null ||
    transport
      .diagnostics()
      .some(entry => entry.severity !== 'info' && !!entry.path && assetPathsMatch(entry.path, path))
  createEffect(
    () => parts.linked(),
    now => {
      linked[1](now)
    },
    { defer: true }
  )
  createEffect(panelDescriptors, () => untrack(layout.refreshDescriptors), { defer: true })
  // An event may stop starting the effect that is being looked at.
  createEffect(
    () => [parts.list(), part[0]()] as const,
    ([list, open]) => {
      if (open !== null && list.length && !list.some(entry => entry.path === open))
        void untrack(() => selectPart(props.path))
    },
    { defer: true }
  )

  /** Pick a particle to inspect it: playback stops so it can be looked at. */
  function pickParticle(id: number | null) {
    picked[1](id)
    if (id !== null && transport.playing[0]()) void transport.toggle()
  }

  const settingsSnapshot = () => copyParticlePreviewSettings(previewSettings)

  // Until the file is read, the view and playback are placeholders. Recording
  // them would pass for a choice this tab made, and an empty file would then
  // open in the Recipe instead of the template gallery.
  const undecided = () => untrack(loading[0])

  function saveSession() {
    if (undecided()) return
    // Every update copies the state of the tab, so this is a single one.
    const camera = transport.preview[0]()?.getCamera?.()
    features.updateViewState(draft =>
      Object.assign(draft, {
        ...(camera && { camera }),
        view: view[0](),
        sections: { ...openSections },
        cameraView: transport.cameraView[0](),
        projection: transport.projection[0](),
        playing: transport.playing[0](),
        ready: transport.ready(),
        time: transport.time[0](),
        previewSettings: settingsSnapshot(),
        previewSettingsVersion: PARTICLE_PREVIEW_SETTINGS_VERSION,
        ...(framed && framedPath === props.path && { framed: { ...framed, entity: entityPath() } })
      })
    )
  }

  function emitState(patch: Partial<ParticleEditorActionState> = {}) {
    if (undecided()) return
    emit('stateChange', {
      view: view[0](),
      panels: layout.snapshot(),
      playing: transport.playing[0](),
      ready: transport.ready(),
      time: transport.time[0](),
      cameraView: transport.cameraView[0](),
      projection: transport.projection[0](),
      texturePath: transport.texturePath[0](),
      diagnostics: transport.diagnostics(),
      previewSettings: settingsSnapshot(),
      ...patch
    })
    footerHints.invalidate()
  }

  /** Panel resizes fire on every drag tick; publish at most once per frame. */
  let pendingFrame: number | null = null
  function scheduleEmitState() {
    if (pendingFrame !== null) return
    pendingFrame = requestAnimationFrame(() => {
      pendingFrame = null
      emitState()
    })
  }

  // Each request to test on an entity is a new object, and answers once.
  let answered: ParticleOnEntity | null = null
  function openOnEntity() {
    const next = props.testEntity ?? null
    if (!next || next === answered) return
    answered = next
    testOn(next)
  }
  createEffect(
    () => props.testEntity,
    () =>
      untrack(() => {
        if (!loading[0]()) openOnEntity()
      }),
    { defer: true }
  )

  async function load() {
    document.invalidate()
    selection++
    part[1](null)
    solo[1](null)
    loading[1](true)
    try {
      const resource = features.document()
      if (!resource?.value.value) {
        const text = props.context ? await props.context.readText(props.path) : ''
        await resource?.load(text, true)
      }
      // Panel transitions save view state synchronously; snapshot it first.
      const session = features.viewState() ? ({ ...features.viewState() } as ViewState) : null
      const restorePlayback = !!session && ('playing' in session || 'time' in session)
      if (session && restorePlayback) {
        transport.playing[1](session.playing === true)
        transport.time[1](session.time ?? 0)
      }
      // A file without components starts in the template gallery.
      const empty = !Object.keys(
        (
          (resource?.parsed.value as Record<string, unknown> | null)?.particle_effect as
            | { components?: object }
            | undefined
        )?.components ?? {}
      ).length
      // Only a view this tab saved counts: the action adapter always reports
      // one, which would hide the gallery for new files.
      const requested = session?.view
      view[1](isParticleView(requested) ? requested : empty ? 'start' : 'recipe')
      picked[1](null)
      const cameraView = session?.cameraView ?? actionState()?.cameraView ?? 'perspective'
      transport.cameraView[1](cameraView)
      const settings =
        (session?.previewSettingsVersion === PARTICLE_PREVIEW_SETTINGS_VERSION
          ? session.previewSettings
          : null) ??
        actionState()?.previewSettings ??
        DEFAULT_PARTICLE_PREVIEW_SETTINGS
      setPreviewSettings(draft => {
        Object.assign(
          draft,
          copyParticlePreviewSettings({ ...DEFAULT_PARTICLE_PREVIEW_SETTINGS, ...settings })
        )
      })
      openOnEntity()
      loading[1](false)
      // Pack-wide texture discovery must not hold the first editable view.
      void assets.refreshCandidates()
      await assets.refreshTexturePath()
      await whenSettled()
      const preview = transport.preview[0]()
      if (!hasCamera()) {
        preview?.setCameraView?.(cameraView)
        if (session?.projection) preview?.setProjection?.(session.projection)
      }
      if (session && restorePlayback)
        await preview?.restoreParticlePlayback?.(session.time ?? 0, session.playing === true)
    } catch (error) {
      document.setEditError(error instanceof Error ? error.message : String(error))
    } finally {
      loading[1](false)
      emitState()
    }
  }

  /** Everything the effect covers over its run, so the view does not depend on the moment. */
  const frame = () =>
    transport.preview[0]()?.frameAll(
      covering(rootTraces.effect()?.bounds ?? null, parts.bounds()) ?? undefined,
      entity.bounds()
    )
  /** The picked particle's whole path, or everything while none is picked. */
  const frameSelection = () => {
    const path = picked[0]() === null ? null : traces.life()
    if (!path?.points.length) return frame()
    transport.preview[0]()?.frameAll(
      path.points.reduce<ParticleBounds | null>((box, { position, size }) => {
        const reach = Math.max(...size) * BEDROCK_MODEL_UNITS_PER_BLOCK
        return covering(box, {
          min: position.map(value => value - reach) as ParticleBounds['min'],
          max: position.map(value => value + reach) as ParticleBounds['max']
        })
      }, null) ?? undefined
    )
  }
  // An effect opens filling the stage, however small or large it is. A moving
  // emitter covers more ground and an entity takes room, so both frame again.
  let framed: FramedStage | null = null
  let framedPath: string | null = null
  // A tab that comes back keeps its camera while the entity and the linked
  // effects it was framed with load again.
  let returning = false
  const savedView = () => {
    const saved = features.viewState() as ViewState | null
    return saved?.camera?.path === props.path ? saved : null
  }
  const hasCamera = () => (framed && framedPath === props.path) || savedView() !== null
  const entityPath = () => previewSettings.entity?.path ?? null
  createEffect(
    () =>
      [
        transport.ready(),
        rootTraces.effect(),
        previewSettings.movement,
        entity.shown(),
        !!parts.bounds(),
        entityPath(),
        !loading[0]() && !entity.loading() && parts.settled()
      ] as const,
    ([ready, traced, movement, shown, linkedBounds, wanted, isSettled]) =>
      untrack(() => {
        if (!ready || !traced || traced.movement !== movement) return
        if (framedPath !== props.path) {
          framedPath = props.path
          framed = savedView()?.framed ?? null
          returning = framed !== null
        }
        const stage = { movement: JSON.stringify(movement), shown, linkedBounds }
        const isSame =
          framed?.movement === stage.movement &&
          framed.shown === shown &&
          framed.linkedBounds === linkedBounds
        if (returning && framed?.movement === stage.movement && framed.entity === wanted) {
          // What cannot come back, such as a deleted entity, leaves the camera alone too.
          if (!isSame && isSettled) framed = stage
          returning = !isSame && !isSettled
          return
        }
        returning = false
        if (isSame) return
        framed = stage
        frame()
      })
  )

  async function reload() {
    await transport.preview[0]()?.reload?.()
    await assets.refreshTexturePath()
    emitState()
  }

  async function testOnIdentifier(identifier: string) {
    const [path] =
      (await props.context?.entities
        ?.requestLightningFind({
          fileType: 'clientEntity',
          cacheKey: 'identifier',
          matches: [identifier]
        })
        .catch(() => [])) ?? []
    if (path) testOn({ path, identifier, locator: null })
  }

  /** Copy the effect into the project under a name of its own, and open the copy. */
  async function duplicate() {
    const context = props.context
    const text = document.source()
    if (!context?.writeText || text === null) return
    try {
      const copy = particleDuplicate({
        text,
        path: partPath(),
        identifier: document.effect()?.identifier ?? null,
        namespace: context.projectNamespace?.() ?? null,
        pack: context.packRoots?.().resourcePack ?? 'RP',
        files: (await context.listFiles?.()) ?? []
      })
      if (!copy) throw new Error('This effect has no identifier to give a copy.')
      await context.writeText(copy.path, copy.text)
      const { entity } = previewSettings
      emit('openWith', 'particle-edit', copy.path, { testEntity: entity && { ...entity } })
    } catch (error) {
      document.setEditError(error instanceof Error ? error.message : String(error))
    }
  }

  /** Go to the clip or controller of an entity that fires the effect. */
  function openUser(user: ParticleUser, firing?: EffectFiring) {
    emit(
      'openWith',
      'model-edit',
      user.path,
      firing && { focusPart: { kind: firing.from, id: firing.id } }
    )
  }

  const openSource = () => emit('openSource', partPath())
  const openTexture = () => {
    const path = transport.texturePath[0]()
    if (path) emit('openTexture', path)
  }

  createEffect(
    () => [props.path, props.context != null] as const,
    () => void untrack(load),
    { defer: true }
  )
  // The project's materials come from its index, which can answer later than the file opens.
  const revision = createQuietRevision(() => props.context)
  createEffect(
    () => [props.context, revision()] as const,
    () => void untrack(assets.refreshMaterials)
  )
  onSettled(() => {
    void untrack(load)
  })
  onCleanup(() => {
    if (pendingFrame !== null) cancelAnimationFrame(pendingFrame)
    document.dispose()
    saveSession()
  })

  const exposed = {
    panels: layout,
    persistTransientState: saveSession,
    flush: async () => {
      await features.document()?.flush()
      await props.links?.flush()
    },
    capabilities: {
      playback: {
        toggle: transport.toggle,
        stop: transport.stop,
        reset: transport.reset,
        seek: transport.seek,
        step: transport.step
      },
      viewport: {
        setCameraView: (view: ParticleEditorActionState['cameraView']) => {
          transport.preview[0]()?.setCameraView(view)
          emitState()
        },
        toggleProjection: () => transport.preview[0]()?.toggleProjection(),
        frameAll: frame,
        frameSelection
      },
      assetLinks: { openSource, openTexture }
    },
    reload,
    undo: document.undo,
    redo: document.redo,
    canUndo: () => document.canUndo(),
    canRedo: () => document.canRedo()
  }

  return {
    props,
    layout,
    loading,
    view: view[0],
    show,
    openSections,
    setSectionOpen,
    reveal,
    openEvent,
    curvesOpen,
    showCurve,
    picked: picked[0],
    pickParticle,
    frame,
    previewSettings,
    document,
    transport,
    traces,
    endsAt,
    parts,
    rootName,
    part: part[0],
    partPath,
    selectPart,
    partProblem,
    muted: (path: string) => !!muted[path],
    setMuted: (path: string, value: boolean) =>
      setMuted(draft => {
        draft[path] = value
      }),
    solo,
    isShown,
    readOnly,
    curves,
    scenario,
    stage,
    guides,
    assets,
    timeline,
    problems,
    problemCount,
    problemsAt,
    users,
    usersOpen,
    entity,
    testOn,
    testOnIdentifier,
    duplicate,
    openUser,
    openSource,
    openTexture,
    reload,
    exposed
  }
}

export type ParticleStudio = ReturnType<typeof createParticleStudio>
