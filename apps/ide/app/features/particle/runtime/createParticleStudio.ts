import type { ContributedFileOpenOptions } from '@salplabs/ide-core'
import {
  createEffect,
  createMemo,
  createSignal,
  createStore,
  onCleanup,
  onSettled,
  untrack
} from '@solidjs/signals'
import type { ParticleSectionId } from '@salplabs/editor-particle'
import { isVanillaResourcePath } from '@salplabs/ide-runtime/vanilla-resource'
import type { LanguageServerConnection } from '@salplabs/ide-runtime/browser'
import type { ParticleRuntime } from '@salplabs/particle-renderer'
import { whenSettled } from '~/shared/settled'
import type { ParticlePreviewContext } from '~/workbench/preview/previewContext'
import type { FooterHintApi } from '~/workbench/editorPanels/footerHints'
import type { PreviewResource } from '~/workbench/resources/editorResources'
import { missingFileError } from '~/workbench/resources/resourceAccess'
import type { FeatureRuntime } from '~/workbench/studio/runtime/featureRuntime'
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
import type { EffectFiring, ParticleUser } from '~/features/shared/effectFirings'
import { createParticleParts } from './particleParts'
import { createParticleTraces, type ParticleTraces } from './particleTraces'
import { createParticleTransport } from './particleTransport'
import { createParticleProblems } from './particleProblems'
import { createParticleFraming, type FramedStage } from './particleFraming'
import { createQuietRevision } from './quietRevision'

export type ParticleStudioProps = {
  path: string
  readonly?: boolean
  /** The entity whose studio opened this effect. */
  testEntity?: ParticleOnEntity | null
  context: ParticlePreviewContext | null
  previewResource: PreviewResource<ParticleRuntime>
  /** Opens the files of effects this one starts. */
  links?: Pick<LinkedFiles, 'open' | 'opened' | 'flush'> | null
  actionState?: unknown
  lspConnection?: LanguageServerConnection | null
  lspUri?: string | null
  footerHints?: FooterHintApi | null
  onStateChange?(state: ParticleEditorActionState): void
  onOpenSource?(path: string): void
  onOpenTexture?(path: string): void
  onOpenWith?(opener: string, path: string, options?: ContributedFileOpenOptions): void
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

/**
 * Particle Studio's composition root. It owns what is open and the session
 * state, and wires the parts: the document (reading and editing the effect),
 * the transport (playback and both clocks), the stage (guides and picking),
 * the scenario, assets (texture, sprites, templates) and the timeline.
 */
export function createParticleStudio(
  props: ParticleStudioProps,
  callbacks: () => ParticleStudioProps | undefined,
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

  const [view, setView] = createSignal<ParticleView>(
    isParticleView(stored?.view) ? stored.view : 'recipe'
  )
  const [openSections, setOpenSections] = createStore(particleOpenSections(stored?.sections))
  /** The event whose actions the Events section shows. */
  const [openEvent, setOpenEvent] = createSignal<string | null>(null)
  const [curvesOpen, setCurvesOpen] = createSignal(false)
  const [usersOpen, setUsersOpen] = createSignal(false)
  /** The particle picked on the stage, by birth order. */
  const [picked, setPicked] = createSignal<number | null>(null)
  const [loading, setLoading] = createSignal(true)
  const [previewSettings, setPreviewSettings] = createStore<ParticlePreviewSettings>(
    copyParticlePreviewSettings(DEFAULT_PARTICLE_PREVIEW_SETTINGS)
  )

  /** The linked effect whose recipe is shown; `null` for the open file. */
  const [part, setPart] = createSignal<string | null>(null)
  const partPath = () => part() ?? props.path
  const readOnly = () => {
    const path = part()
    return path === null ? !!props.readonly : isVanillaResourcePath(path)
  }
  /** Linked effects left out on the stage; a solo leaves out everything else. */
  const [muted, setMuted] = createStore<Record<string, boolean>>({})
  const [solo, setSolo] = createSignal<string | null>(null)
  const isShown = (path: string) => {
    // An edit can unlink the soloed or muted effect, and with it the button to undo that.
    if (!parts.linked()) return true
    const alone = solo()
    return alone !== null && parts.list().some(entry => entry.path === alone)
      ? alone === path
      : !muted[path]
  }

  // The open file keeps playing whichever recipe is shown.
  const document = createParticleDocument({
    path: () => props.path,
    resource: features.document,
    linked: () => {
      const path = part()
      return path === null ? null : { path, resource: props.links?.open(path) }
    },
    readonly: readOnly,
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
    source: document.root.parsed,
    config: document.root.config,
    settings: previewSettings,
    picked: () => (part() === null ? picked() : null)
  })
  const parts = createParticleParts({
    context: () => props.context,
    path: () => props.path,
    source: document.root.parsed,
    links: () => props.links ?? null,
    settings: previewSettings,
    locator: entity.locator,
    trace: rootTraces.effect
  })
  const panelDescriptors = createMemo(() => particlePanelDescriptors(parts.linked()))
  const layout = features.panels(panelDescriptors)
  const partRun = () => {
    const path = part()
    return path === null ? null : parts.run(path)
  }
  const partTraces = createParticleTraces({
    locator: entity.locator,
    path: partPath,
    source: () => (part() === null ? null : document.parsed()),
    config: () => (part() === null ? null : document.config()),
    settings: previewSettings,
    picked: () => (part() === null ? null : picked()),
    fired: partRun
  })
  const shownTraces = () => (part() === null ? rootTraces : partTraces)
  /** What the effect whose recipe is shown does over time. */
  const traces: ParticleTraces = {
    effect: () => shownTraces().effect(),
    life: () => shownTraces().life(),
    endsAt: () => shownTraces().endsAt(),
    settled: () => shownTraces().settled()
  }
  /** When everything a one-shot effect leads to is over. */
  const endsAt = createMemo(() => {
    const end = rootTraces.endsAt()
    return end === null ? null : Math.max(end, parts.lastEnd())
  })
  const transport = createParticleTransport({
    previewSettings,
    setPreviewSettings,
    life: traces.life,
    picked: () => picked() !== null,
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
    const path = part()
    return path === null || parts.list().some(entry => entry.path === path && entry.atEmitter)
      ? stage.guides()
      : null
  }
  const rootName = () => {
    const effect = document.root.parsed()?.particle_effect as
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
        playing: transport.playing(),
        picked: picked() !== null,
        handles: hasHandles()
      })
  )

  const problems = createParticleProblems(document, transport.diagnostics, partPath)

  createEffect(
    () => [loading(), view(), { ...openSections }] as const,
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
    setView(next)
    showPanel('recipe')
  }
  function setSectionOpen(section: ParticleSectionId, open: boolean) {
    setOpenSections(draft => {
      draft[section] = open
    })
  }
  /** Show a section of the Recipe, and an event inside it. */
  function reveal(section: ParticleSectionId, event?: string) {
    if (event !== undefined) setOpenEvent(event)
    setSectionOpen(section, true)
    show('recipe')
  }

  /** Open one curve in the graph editor, or in the Recipe when it has no plain keys. */
  function showCurve(key: string) {
    if (curves.reveal({ curve: key }) && curves.graph.keys.length) {
      curves.writeOpen(true)
      return showPanel('timeline')
    }
    setCurvesOpen(true)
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
      await resource.flushEdits()
      if (token !== selection) return
      const { missing, editError } = resource.snapshot()
      const problem =
        missingFileError(resource, missing) ?? (resource.document.text.length ? null : editError)
      if (problem) return document.setEditError(problem)
    }
    document.invalidate()
    timeline.setPick(null)
    setPicked(null)
    setOpenEvent(null)
    setPart(next)
    show('recipe')
    await whenSettled()
    if (token !== selection) return
    await assets.refreshTexturePath()
    if (token === selection) emitState()
  }
  createEffect(panelDescriptors, () => untrack(layout.refreshDescriptors), { defer: true })
  // An event may stop starting the effect that is being looked at.
  createEffect(
    () => [parts.list(), part()] as const,
    ([list, open]) => {
      if (open !== null && list.length && !list.some(entry => entry.path === open))
        void untrack(() => selectPart(props.path))
    },
    { defer: true }
  )

  /** Pick a particle to inspect it: playback stops so it can be looked at. */
  function pickParticle(id: number | null) {
    setPicked(id)
    if (id !== null && transport.playing()) void transport.toggle()
  }

  const settingsSnapshot = () => copyParticlePreviewSettings(previewSettings)

  // Until the file is read, the view and playback are placeholders. Recording
  // them would pass for a choice this tab made, and an empty file would then
  // open in the Recipe instead of the template gallery.
  const loadingNow = () => untrack(loading)

  function saveSession() {
    if (loadingNow()) return
    // Every update copies the state of the tab, so this is a single one.
    const camera = transport.preview()?.getCamera?.()
    features.updateViewState(draft =>
      Object.assign(draft, {
        ...(camera && { camera }),
        view: view(),
        sections: { ...openSections },
        cameraView: transport.cameraView(),
        projection: transport.projection(),
        playing: transport.playing(),
        ready: transport.ready(),
        time: transport.time(),
        previewSettings: settingsSnapshot(),
        previewSettingsVersion: PARTICLE_PREVIEW_SETTINGS_VERSION,
        ...framing.snapshot()
      })
    )
  }

  function emitState(patch: Partial<ParticleEditorActionState> = {}) {
    if (loadingNow()) return
    callbacks()?.onStateChange?.({
      view: view(),
      playing: transport.playing(),
      ready: transport.ready(),
      time: transport.time(),
      cameraView: transport.cameraView(),
      projection: transport.projection(),
      texturePath: transport.texturePath(),
      diagnostics: transport.diagnostics(),
      previewSettings: settingsSnapshot(),
      ...patch
    })
    footerHints.invalidate()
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
        if (!loading()) openOnEntity()
      }),
    { defer: true }
  )

  async function load() {
    document.invalidate()
    selection++
    setPart(null)
    setSolo(null)
    setLoading(true)
    try {
      const resource = features.document()
      if (!resource?.parsed.value) await resource?.flushEdits()
      // Panel transitions save view state synchronously; snapshot it first.
      const session = features.viewState() ? ({ ...features.viewState() } as ViewState) : null
      const restorePlayback = !!session && ('playing' in session || 'time' in session)
      if (session && restorePlayback) {
        transport.writePlaying(session.playing === true)
        transport.writeTime(session.time ?? 0)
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
      setView(isParticleView(requested) ? requested : empty ? 'start' : 'recipe')
      setPicked(null)
      const cameraView = session?.cameraView ?? actionState()?.cameraView ?? 'perspective'
      transport.writeCameraView(cameraView)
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
      setLoading(false)
      // Pack-wide texture discovery must not hold the first editable view.
      void assets.refreshCandidates()
      await assets.refreshTexturePath()
      await whenSettled()
      const preview = transport.preview()
      if (!framing.hasCamera()) {
        preview?.setCameraView?.(cameraView)
        if (session?.projection) preview?.setProjection?.(session.projection)
      }
      if (session && restorePlayback)
        await preview?.restoreParticlePlayback?.(session.time ?? 0, session.playing === true)
    } catch (error) {
      document.setEditError(error instanceof Error ? error.message : String(error))
    } finally {
      setLoading(false)
      emitState()
    }
  }

  const framing = createParticleFraming({
    path: () => props.path,
    viewState: () => features.viewState() as ViewState | null,
    loading,
    transport,
    rootTraces,
    parts,
    entity,
    previewSettings,
    selection: () => (picked() === null ? null : traces.life())
  })

  async function reload() {
    await transport.preview()?.reload?.()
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
      callbacks()?.onOpenWith?.('particle-edit', copy.path, {
        testEntity: entity && { ...entity }
      })
    } catch (error) {
      document.setEditError(error instanceof Error ? error.message : String(error))
    }
  }

  /** Go to the clip or controller of an entity that fires the effect. */
  function openUser(user: ParticleUser, firing?: EffectFiring) {
    callbacks()?.onOpenWith?.(
      'model-edit',
      user.path,
      firing && { focusPart: { kind: firing.from, id: firing.id } }
    )
  }

  const openSource = () => callbacks()?.onOpenSource?.(partPath())
  const openTexture = () => {
    const path = transport.texturePath()
    if (path) callbacks()?.onOpenTexture?.(path)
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
    selection++
    document.dispose()
    saveSession()
  })

  const exposed = {
    panels: layout,
    persistTransientState: saveSession,
    heldBytes: () => 0,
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
          transport.preview()?.setCameraView(view)
          void whenSettled(() => emitState())
        },
        toggleProjection: () => transport.preview()?.toggleProjection(),
        frameAll: framing.frame,
        frameSelection: framing.frameSelection
      },
      assetLinks: { openSource, openTexture }
    },
    reload,
    undo: document.undo,
    redo: document.redo,
    canUndo: document.canUndo,
    canRedo: document.canRedo
  }

  return {
    props,
    layout,
    loading,
    view,
    show,
    openSections,
    setSectionOpen,
    reveal,
    openEvent,
    setOpenEvent,
    curvesOpen,
    setCurvesOpen,
    showCurve,
    picked,
    pickParticle,
    frame: framing.frame,
    previewSettings,
    document,
    transport,
    traces,
    endsAt,
    parts,
    rootName,
    part,
    partPath,
    selectPart,
    muted: (path: string) => !!muted[path],
    setMuted: (path: string, value: boolean) =>
      setMuted(draft => {
        draft[path] = value
      }),
    solo,
    setSolo,
    isShown,
    readOnly,
    curves,
    scenario,
    stage,
    guides,
    assets,
    timeline,
    problems,
    users,
    usersOpen,
    setUsersOpen,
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
