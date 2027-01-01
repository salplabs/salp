import {
  Alert,
  Badge,
  Button,
  EditorPanelHost,
  LoadingState,
  PanelIdentity,
  PlaybackStateBadge,
  playbackState,
  TransportControls,
  ToolbarToggleButton,
  ViewShown
} from '@salplabs/ui'
import {
  Errored,
  Loading,
  createMemo,
  Match,
  onSettled,
  Show,
  Switch,
  untrack,
  useContext
} from 'solid-js'
import {
  createParticlePreviewPanel,
  type ParticlePreviewPanelInput
} from '../../../app/features/particle/runtime/createParticlePreviewPanel'
import {
  createParticleStudio,
  type ParticleStudioProps
} from '../../../app/features/particle/runtime/createParticleStudio'
import type { CanonicalFeatureModel } from '../studio/canonicalFeature'
import { StudioOpening } from '../studio/StudioOpening'
import { useCanonicalFeature } from '../studio/useCanonicalFeature'
import { ParticleContext } from './ParticleContext'
import { ParticleRecipe, ParticleRecipeActions } from './ParticleRecipe'
import { ParticleScenarioPanel } from './ParticleScenario'
import {
  createStageBar,
  ParticleScenarioToggle,
  ParticleStageBar,
  PickedParticle
} from './ParticleStageBar'
import { ParticleParts } from './ParticleParts'
import { ParticleGraph } from './ParticleGraph'
import { ParticleTimeline } from './ParticleTimeline'
import { ParticleViewport } from './ParticleViewport'
import { ParticleStart } from './ParticleStart'
import { ParticleProblems } from './ParticleViews'
import type { ParticleStudio } from './types'

type ParticleProps = ParticleStudioProps & { readonly?: boolean }
export function ParticleEditor(props: { model: CanonicalFeatureModel<ParticleProps> }) {
  return (
    <Errored
      fallback={error => (
        <Alert tone="danger" title="Particle Studio failed" description={String(error())} />
      )}
    >
      <Loading fallback={<LoadingState label="Loading Particle Studio" />}>
        <ParticleContent model={props.model} />
      </Loading>
    </Errored>
  )
}

function ParticleContent(props: { model: CanonicalFeatureModel<ParticleProps> }) {
  const model = createMemo(() => props.model)
  const feature = untrack(() => useCanonicalFeature(model()))
  const edit = untrack(() => model().getSnapshot().kind === 'particle-edit')
  const studio = edit
    ? untrack(() => createParticleStudio(feature.props, feature.emit, feature.runtime))
    : null
  const isPanelShown = useContext(ViewShown)
  const previewInput = new Proxy({} as ParticlePreviewPanelInput, {
    get(_target, key) {
      if (key === 'isPanelShown') return isPanelShown
      if (key === 'liveEdit') return edit
      if (key === 'initialPlaying') return studio?.transport.playing[0]()
      if (key === 'previewSettings') return studio?.previewSettings
      if (key === 'guides') return studio?.guides()
      if (key === 'onHandle') return studio?.stage.onHandle
      if (key === 'picked') return studio?.picked()
      if (key === 'pickedPath') return studio?.traces.life()
      if (key === 'onPick') return studio?.pickParticle
      if (key === 'part') return studio?.part()
      if (key === 'isShown') return studio?.isShown
      if (key === 'entity') return studio?.entity
      if (key === 'effectDuration') return studio?.endsAt()
      // A short pause tells one run of a one-shot effect from the next.
      if (key === 'replayAt') {
        const end = studio?.endsAt() ?? null
        return end === null ? null : end + 0.4
      }
      return Reflect.get(feature.props, key)
    }
  })
  const preview = untrack(() => createParticlePreviewPanel(previewInput, feature.runtime))
  if (studio)
    onSettled(() => {
      studio.transport.preview[1](preview.exposed)
      return () => {
        studio.transport.preview[1](null)
      }
    })
  feature.connect(
    studio
      ? studio.exposed
      : {
          capabilities: {
            playback: {
              toggle: preview.exposed.toggleParticlePlayback,
              stop: preview.exposed.stopParticlePlayback,
              seek: async time => {
                await preview.exposed.seekParticle(time)
              }
            }
          },
          reload: preview.exposed.reload,
          persistTransientState: preview.saveCamera
        },
    studio?.layout
  )
  if (!studio) return <ParticleViewport preview={preview} />
  /** The timeline draws what a run of the effect does. A broken effect has none. */
  const isReady = () =>
    (studio.traces.settled() && !preview.loading[0]()) ||
    !!studio.document.sourceError() ||
    (feature.runtime.document()?.loading.value === false && !studio.document.parsed())
  return (
    <ParticleContext
      value={{
        studio,
        features: feature.runtime,
        readOnly: studio.readOnly,
        codeOptions: feature.codeOptions
      }}
    >
      <StudioOpening label="Loading Particle Studio" ready={isReady()}>
        <ParticleWorkspace studio={studio} preview={preview} />
      </StudioOpening>
    </ParticleContext>
  )
}

const VIEW_TITLE = {
  scenario: { icon: 'sliders-horizontal', title: 'Scenario', subtitle: 'Preview only' },
  problems: { icon: 'circle-alert', title: 'Problems', subtitle: undefined },
  start: { icon: 'wand-sparkles', title: 'Start from an example', subtitle: undefined }
} as const

function ParticleWorkspace(props: {
  studio: ParticleStudio
  preview: ReturnType<typeof createParticlePreviewPanel>
}) {
  const studio = props.studio
  const stageBar = createStageBar(studio)
  const { document, transport, timeline } = studio
  // Same states and badge as Model Studio's timeline dock.
  const playState = () => playbackState(transport.playing[0](), transport.time[0]() > 0)
  const name = () => document.effect()?.identifier?.replace(/^[^:]+:/, '') ?? 'Unnamed effect'
  const file = () => studio.partPath().split('/').at(-1) ?? studio.partPath()
  const otherView = () => {
    const view = studio.view()
    return view === 'recipe' ? null : VIEW_TITLE[view]
  }
  return (
    <div class="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <Show when={document.sourceConflict() || document.sourceError() || document.editError()}>
        <Alert
          tone="warning"
          title={
            document.sourceConflict()
              ? 'Source changed externally. Your visual edits are preserved.'
              : (document.sourceError() ?? document.editError() ?? '')
          }
          actions={
            <Show
              when={document.sourceConflict()}
              fallback={
                <>
                  <Button label="Details" size="xs" onClick={() => studio.show('problems')} />
                  <Show when={document.editError() && !document.sourceError()}>
                    <Button
                      label="Dismiss message"
                      icon="x"
                      size="xs"
                      variant="ghost"
                      onClick={() => document.setEditError(null)}
                    />
                  </Show>
                </>
              }
            >
              <Button
                label="Reload external"
                size="xs"
                onClick={() => void document.resolveConflict(true)}
              />
              <Button
                label="Keep my edits"
                size="xs"
                variant="ghost"
                onClick={() => void document.resolveConflict(false)}
              />
            </Show>
          }
        />
      </Show>
      <Show when={studio.readOnly()}>
        <Alert
          tone="info"
          title="This effect cannot be edited here. Duplicate it into your project to change it."
          actions={
            <Show when={studio.props.context?.writeText}>
              <Button
                label="Duplicate"
                icon="copy"
                size="xs"
                onClick={() => void studio.duplicate()}
              />
            </Show>
          }
        />
      </Show>
      <EditorPanelHost
        layout={{ descriptors: studio.layout.descriptors(), state: studio.layout.state }}
        commands={studio.layout}
        ariaLabel="Particle Studio panels"
        renderHeaderBadge={panel =>
          panel.id === 'timeline' ? <PlaybackStateBadge state={playState()} /> : undefined
        }
        renderHeaderTitle={panel =>
          panel.id === 'timeline' ? (
            <PanelIdentity
              icon="timeline"
              title="Timeline"
              subtitle={`${name()} · ${transport.clock.length().toFixed(2)}s`}
            />
          ) : panel.id === 'recipe' ? (
            <Show
              when={otherView()}
              fallback={
                <PanelIdentity
                  icon="sparkles"
                  title={name()}
                  subtitle={file()}
                  hint={`${document.effect()?.identifier ?? ''}\n${studio.partPath()}`.trim()}
                  status={
                    <Show when={document.dirty()}>
                      <Badge shape="dot" tone="warning" aria-label="Unsaved changes" />
                    </Show>
                  }
                />
              }
            >
              {view => (
                <PanelIdentity icon={view().icon} title={view().title} subtitle={view().subtitle} />
              )}
            </Show>
          ) : undefined
        }
        renderHeaderActions={panel =>
          panel.id === 'timeline' ? (
            <>
              <ToolbarToggleButton
                label="Graph editor"
                icon="chart-spline"
                size="xs"
                pressed={studio.curves.open[0]()}
                onPressedChange={open => studio.curves.open[1](open)}
              />
              <TransportControls
                subject="particles"
                marker="event"
                playing={transport.playing[0]()}
                disabled={!transport.ready() || !!document.sourceError()}
                onTogglePlay={() => void transport.toggle()}
                onStop={() => void transport.stop()}
                onPrevious={() => timeline.navigate('previous')}
                onNext={() => timeline.navigate('next')}
                loop={studio.previewSettings.loop}
                onLoopChange={loop => transport.updateSetting('loop', loop)}
              />
            </>
          ) : panel.id === 'recipe' ? (
            <ParticleRecipeActions />
          ) : undefined
        }
        renderPanel={panel => {
          if (panel.id === 'preview')
            return (
              <div class="flex min-h-0 flex-1 flex-col">
                <ParticleViewport
                  onFrame={studio.frame}
                  preview={props.preview}
                  editable
                  onTexture={() => studio.reveal('look')}
                  missing={studio.entity.missing()}
                  onDisplay={(key, value) => transport.updateSetting(key, value)}
                  selection={studio.picked() === null ? null : `Particle ${studio.picked()! + 1}`}
                  peak={studio.parts.linked() ? null : (studio.traces.effect()?.peak ?? null)}
                  toolbar={<ParticleScenarioToggle />}
                  bottomBar={stageBar.visible()}
                >
                  <Show when={props.preview.marker()}>
                    {marker => <PickedParticle marker={marker()} />}
                  </Show>
                  <ParticleStageBar bar={stageBar} />
                </ParticleViewport>
              </div>
            )
          if (panel.id === 'parts') return <ParticleParts />
          if (panel.id === 'timeline')
            return (
              <Show when={studio.curves.open[0]()} fallback={<ParticleTimeline />}>
                <ParticleGraph />
              </Show>
            )
          return (
            <div class="flex min-h-0 flex-1 flex-col">
              <Switch fallback={<ParticleRecipe />}>
                <Match when={studio.view() === 'scenario'}>
                  <ParticleScenarioPanel />
                </Match>
                <Match when={studio.view() === 'problems'}>
                  <ParticleProblems />
                </Match>
                <Match when={studio.view() === 'start'}>
                  <ParticleStart />
                </Match>
              </Switch>
            </div>
          )
        }}
      />
    </div>
  )
}
