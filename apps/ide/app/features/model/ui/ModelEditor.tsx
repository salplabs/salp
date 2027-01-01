import type { ContributedFileOpenOptions } from '@salplabs/ide-core'
import {
  createEffect,
  createSignal,
  Errored,
  Loading,
  Match,
  Show,
  Switch,
  untrack
} from 'solid-js'
import {
  Alert,
  Badge,
  PanelIdentity,
  Button,
  EditorPanelHost,
  LoadingState,
  ToolbarButton,
  ToolbarToggleButton,
  PlaybackStateBadge,
  playbackState,
  TransportControls
} from '@salplabs/ui'
import type { ModelPaneModel } from './contracts'
import { StudioOpening } from '~/workbench/studio/ui/StudioOpening'
import { useModelRuntime } from './useModelRuntime'
import { MissingAssetsNotice } from '~/vanillaPacks/ui/MissingAssetsNotice'
import { ModelViewport } from './ModelViewport'
import { ModelAnimationDialogs } from './ModelAnimationDialogs'
import { ModelCodeContext } from './ModelCodeContext'
import { ModelTimeline } from './ModelTimeline'
import { ModelLogic } from './ModelLogic'
import { ModelPlay } from './ModelPlay'
import { showMessage } from '~/shell/notifications/showMessage'
import { ModelParts } from './ModelParts'
import { ModelPartsAdd } from './ModelPartsAdd'
import { ModelPartsOpen, ModelPartsTitle } from './ModelPartsTitle'
import type { EffectItem, LookItem } from './partsSelection'
import { createSetupCardState, ModelGeometrySetupCard } from './ModelSetup'
import {
  createInspectorHeading,
  InspectorHeadingActions,
  InspectorHeadingTitle
} from './ModelInspectorHeading'
import { ModelStudioInspector } from './ModelStudioInspector'

/** The inspector names what it is showing. */
const FOCUS_TITLES = {
  model: 'Model',
  look: 'Look',
  motion: 'Motion',
  behaviour: 'Behaviour',
  entity: 'Entity',
  scripts: 'Scripts',
  effects: 'Effects'
} as const

export function ModelEditor(props: { model: ModelPaneModel }) {
  return (
    <Errored
      fallback={error => (
        <Alert tone="danger" title="Model studio failed" description={String(error())} />
      )}
    >
      <ModelEditorContent model={props.model} />
    </Errored>
  )
}
function ModelEditorContent(props: { model: ModelPaneModel }) {
  const studio = useModelRuntime(untrack(() => props.model))
  return (
    <Loading fallback={<LoadingState label="Loading Model Studio" variant="fill" />}>
      <ModelStudioView studio={studio} />
    </Loading>
  )
}
/** Parts lists the bones of the model and the parts of the entity that shows it. */
function isReady({ api, preview }: ReturnType<typeof useModelRuntime>) {
  if (!api || preview.error()) return true
  if (api.loading() || preview.loading()) return false
  return preview.exposed.entityResolved() || !preview.exposed.projectIndexReady()
}
export function ModelStudioView(props: { studio: ReturnType<typeof useModelRuntime> }) {
  return (
    <Show
      when={!props.studio.props.readonly}
      fallback={<ModelViewport api={null} preview={props.studio.preview} />}
    >
      <StudioOpening label="Loading Model Studio" ready={isReady(props.studio)}>
        <ModelEditableView studio={props.studio} />
      </StudioOpening>
    </Show>
  )
}
function ModelEditableView(props: { studio: ReturnType<typeof useModelRuntime> }) {
  const studio = untrack(() => props.studio)
  const api = studio.api
  if (!api) return <ModelViewport api={null} preview={studio.preview} />
  const layout = api.modelPanelLayout
  const commands = {
    activate: layout.activate,
    toggle: layout.toggle,
    setOpen: layout.setOpen,
    setCollapsed: layout.setCollapsed,
    setSize: layout.setSize,
    resetSize: layout.resetSize,
    resizeEnd: layout.notifyResizeEnd
  }
  const clips = () => api.animationClips,
    playback = () => api.animationPlayback,
    timeline = () => api.animationTimeline
  // What Parts picked in the Look and Behaviour groups; the inspector and dock follow it.
  const [look, setLook] = createSignal<LookItem | null>(null)
  const [controller, setController] = createSignal<string | null>(null)
  const [effect, setEffect] = createSignal<EffectItem | null>(null)
  const setup = createSetupCardState()
  const selection = {
    look,
    setLook: (item: LookItem | null) => setLook(() => item),
    controller,
    setController: (id: string | null) => setController(() => id),
    effect,
    setEffect: (item: EffectItem | null) => setEffect(() => item),
    tell: (message: string | null) => {
      if (message) showMessage('model', message, 'warning')
    }
  }
  const focus = () => api.studioFocus()
  const openFile = (path: string, openerId: string, options?: ContributedFileOpenOptions) =>
    api.openFile(path, openerId, options)
  const heading = createInspectorHeading({ api, preview: studio.preview, selection, openFile })
  // The scenario (queries, presets, trace) shows in the inspector, beside the model, not over it.
  const [scenarioOpen, setScenarioOpen] = createSignal(false)
  const blockStates = () => studio.preview.exposed.blockStates().length > 0
  const scenario = {
    open: scenarioOpen,
    setOpen: (open: boolean) => {
      setScenarioOpen(open)
      if (open) layout.setOpen('inspector', true)
    }
  }
  // Another studio asked for one of the entity's parts; show it once the entity is known.
  let shownPart: object | null = null
  createEffect(
    () => [studio.props.focusPart, studio.preview.exposed.entity()] as const,
    ([part, entity]) =>
      untrack(() => {
        if (!part || !entity || part === shownPart) return
        shownPart = part
        layout.setOpen('inspector', true)
        if (part.kind === 'clip') return void heading.pickClip(part.id)
        selection.setController(part.id)
        api.setStudioFocus('behaviour')
      })
  )
  // An undo or redo the studio refused (a file changed elsewhere) says why.
  createEffect(
    () => studio.preview.exposed.fileEditNotice(),
    message => selection.tell(message)
  )
  // Picking a part puts the inspector back on it.
  createEffect(
    () => [focus(), look(), controller(), api.currentBone()],
    () => {
      setScenarioOpen(false)
    },
    { defer: true }
  )
  const playState = () => {
    const id = clips().selectedAnimation
    return playbackState(playback().animatePlaying, !!id && playback().isClipPaused(id))
  }
  return (
    <ModelCodeContext
      value={{ filePath: () => api.animationTimeline.filePath, options: studio.codeOptions }}
    >
      <div
        ref={studio.setRoot}
        aria-label="Model Studio"
        class="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      >
        <Show when={api.modelIssueError() || api.modelSourceConflict()}>
          <Alert
            tone="warning"
            title={
              api.modelSourceConflict()
                ? 'Source changed externally. Your model edits are preserved.'
                : (api.modelIssueError() ?? '')
            }
            actions={
              <Show when={api.modelSourceConflict()}>
                <Button
                  label="Reload external"
                  size="xs"
                  onClick={() => void api.resolveModelSourceConflict(true)}
                />
                <Button
                  label="Keep my edits"
                  size="xs"
                  onClick={() => void api.resolveModelSourceConflict(false)}
                />
              </Show>
            }
          />
        </Show>
        <Show when={api.assetError()}>
          <Alert
            tone="warning"
            title={api.assetError() ?? ''}
            actions={
              <Button
                label="Retry linked assets"
                size="xs"
                onClick={() => void api.retryLinkedAssets()}
              />
            }
          />
        </Show>
        <Show when={api.error()}>
          <Alert tone="danger" title={api.error() ?? ''} />
        </Show>
        <EditorPanelHost
          layout={{
            descriptors: layout.descriptors().map(descriptor =>
              descriptor.id === 'dock'
                ? { ...descriptor, label: focus() === 'behaviour' ? 'States' : 'Timeline' }
                : descriptor.id === 'inspector'
                  ? {
                      ...descriptor,
                      label: scenarioOpen()
                        ? blockStates()
                          ? 'Block states'
                          : 'Scenario'
                        : (heading.info()?.kind ?? FOCUS_TITLES[focus()])
                    }
                  : descriptor
            ),
            state: layout.state
          }}
          commands={commands}
          ariaLabel="Model Studio panels"
          renderHeaderTitle={panel => (
            <Switch>
              <Match when={panel.id === 'parts'}>
                <ModelPartsTitle
                  api={api}
                  preview={studio.preview}
                  isUnsaved={
                    studio.resource()?.dirty.value || studio.props.files?.dirty.value || false
                  }
                />
              </Match>
              <Match when={panel.id === 'inspector' && scenarioOpen()}>
                <PanelIdentity
                  icon="sliders-horizontal"
                  title={blockStates() ? 'Block states' : 'Scenario'}
                  subtitle={
                    blockStates()
                      ? 'The states the block is drawn in'
                      : 'What the entity sees: queries, presets and the trace'
                  }
                />
              </Match>
              <Match when={panel.id === 'inspector'}>
                <InspectorHeadingTitle heading={heading} api={api} />
              </Match>
              <Match when={panel.id === 'dock' && focus() === 'behaviour'}>
                <PanelIdentity
                  icon="workflow"
                  title={controller() ? heading.controllerName(controller()!) : 'States'}
                  subtitle={controller() ? `States · ${controller()}` : 'Pick a controller'}
                  hint={controller() ?? undefined}
                />
              </Match>
              <Match when={panel.id === 'dock'}>
                <PanelIdentity
                  icon="film"
                  title={
                    clips().selectedAnimation
                      ? (heading.info()?.name ?? clips().shortClipLabel(clips().selectedAnimation!))
                      : 'Timeline'
                  }
                  subtitle={
                    clips().activeAnimateClip
                      ? `Timeline · ${timeline().duration.toFixed(2)}s`
                      : 'Pick a clip'
                  }
                  status={
                    <Show when={clips().animationDirty}>
                      <Badge shape="dot" tone="warning" aria-label="Unsaved animation edits" />
                    </Show>
                  }
                />
              </Match>
            </Switch>
          )}
          renderHeaderBadge={panel =>
            panel.id === 'dock' && focus() === 'motion' && clips().activeAnimateClip ? (
              <PlaybackStateBadge state={playState()} />
            ) : undefined
          }
          renderHeaderActions={panel =>
            panel.id === 'parts' ? (
              <>
                <ModelPartsAdd
                  api={api}
                  preview={studio.preview}
                  selection={selection}
                  setup={setup}
                />
                <ModelPartsOpen api={api} preview={studio.preview} />
              </>
            ) : panel.id === 'inspector' && scenarioOpen() ? (
              <ToolbarButton
                label="Close the scenario"
                tooltip="Close"
                icon="x"
                size="xs"
                onClick={() => setScenarioOpen(false)}
              />
            ) : panel.id === 'inspector' ? (
              <InspectorHeadingActions heading={heading} preview={studio.preview} />
            ) : panel.id === 'dock' && focus() === 'motion' ? (
              <>
                <ToolbarToggleButton
                  label="Graph editor"
                  icon="chart-spline"
                  size="xs"
                  pressed={api.timelineView() === 'graph'}
                  onPressedChange={value => api.setTimelineView(value ? 'graph' : 'dope')}
                />
                <ToolbarButton
                  label="Add keyframe"
                  icon="diamond-plus"
                  size="xs"
                  shortcuts={['K']}
                  disabled={!timeline().hasActiveClip || timeline().currentElementLocked}
                  onClick={() =>
                    timeline().addAnimateKeyframeAtTime(
                      timeline().selectedTime ?? timeline().currentTime
                    )
                  }
                />
                <TransportControls
                  playing={playback().animatePlaying}
                  disabled={!timeline().hasActiveClip}
                  onTogglePlay={() => void api.exposed.capabilities.model.toggleAnimatePlayback()}
                  onStop={() => api.exposed.capabilities.model.stopAnimatePlayback()}
                  onPrevious={() => timeline().navigateAnimateKeyframe('previous')}
                  onNext={() => timeline().navigateAnimateKeyframe('next')}
                />
              </>
            ) : undefined
          }
          renderPanel={panel => {
            switch (panel.id) {
              case 'preview':
                return (
                  <Show
                    when={!api.missingGeometry()}
                    fallback={
                      <div class="flex min-h-0 flex-1 items-center justify-center overflow-y-auto p-4">
                        <div class="flex w-full max-w-sm flex-col gap-2">
                          <MissingAssetsNotice missing={api.missingAssets()} />
                          <ModelGeometrySetupCard api={api} preview={studio.preview} />
                        </div>
                      </div>
                    }
                  >
                    <ModelViewport api={api} preview={studio.preview} scenario={scenario} />
                  </Show>
                )
              case 'parts':
                return (
                  <ModelParts
                    api={api}
                    preview={studio.preview}
                    selection={selection}
                    heading={heading}
                    openFile={openFile}
                    setup={setup}
                  />
                )
              case 'inspector':
                return (
                  <Show
                    when={!scenarioOpen()}
                    fallback={
                      <div class="flex min-h-0 flex-1 flex-col overflow-y-auto">
                        <ModelPlay preview={studio.preview} />
                      </div>
                    }
                  >
                    <ModelStudioInspector
                      api={api}
                      preview={studio.preview}
                      selection={selection}
                      heading={heading}
                    />
                  </Show>
                )
              case 'dock':
                return (
                  <Switch>
                    <Match when={focus() === 'motion'}>
                      <ModelTimeline api={api} preview={studio.preview} />
                    </Match>
                    <Match when={focus() === 'behaviour'}>
                      <ModelLogic preview={studio.preview} controller={controller()} />
                    </Match>
                  </Switch>
                )
            }
          }}
        />
        <ModelAnimationDialogs api={api} />
      </div>
    </ModelCodeContext>
  )
}
