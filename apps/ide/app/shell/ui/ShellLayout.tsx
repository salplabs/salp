import { WorkspaceNotices } from '../notifications/ui/WorkspaceNotices'
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  lazy,
  Loading,
  onSettled,
  Show
} from 'solid-js'
import { Portal, type JSX } from '@solidjs/web'
import { EditorWorkspaceView } from '~/workbench/editor/ui/EditorWorkspaceView'
import { LoadingState, ResizeHandle, Surface, ToastApiProvider, ToolbarButton } from '@salplabs/ui'
import type { ShellRegionId } from '@salplabs/ide-core/layout'
import type { WorkbenchHost, WorkbenchOutlets } from '../host'
import { SidebarProvider } from '../sidebar/ui/SidebarContext'
import { SidebarPanels } from '../sidebar/ui/SidebarPanels'
import { SummonShortcut } from '~/workbench/agent/summonShortcut'
import { ActivityBar, NavigationButton } from './ActivityBar'
import { ShellTitlebar } from './ShellTitlebar'
import { ShellStatusBar } from './ShellStatusBar'
import { OutputTabs } from './OutputTabs'
import { useSidebarWidths } from './useSidebarWidths'
import { shellStyles as s } from './shell.styles'
import '~/boot/shell.css'

const NotificationToasts = lazy(() =>
  import('../notifications/ui/NotificationToasts').then(m => ({ default: m.NotificationToasts }))
)
const AgentDock = lazy(() =>
  import('~/workbench/agent/ui/AgentDock').then(m => ({ default: m.AgentDock }))
)
const loadProjectLibrary = () =>
  import('~/project/library/ui/ProjectLibrary').then(m => ({ default: m.ProjectLibrary }))
const ProjectLibrary = lazy(loadProjectLibrary)
// Hub-first boots (no remembered workspace) show the library first: fetch it now.
try {
  if (!localStorage.getItem('salp-last-workspace-id'))
    void ProjectLibrary.preload().catch(() => undefined)
} catch {
  // Restricted storage: the library loads when it is first shown.
}
const Windows = lazy(() => import('../windows/ui/Windows').then(m => ({ default: m.Windows })))
const OutputPanels = lazy(() =>
  import('~/workbench/output/ui/OutputPanels').then(m => ({ default: m.OutputPanels }))
)
const WorkflowDialogs = lazy(() =>
  import('../workflows/ui/WorkflowDialogs').then(m => ({ default: m.WorkflowDialogs }))
)

export function ShellLayout(props: { host: WorkbenchHost; outlets: WorkbenchOutlets }) {
  const { state } = props.host
  const [agentDock, setAgentDock] = createSignal<HTMLElement | null>(null, { ownedWrite: true })
  const commands = props.host.commands
  const mobile = createMemo(() => state.navigation.mobile)
  const tabs = createMemo(() => state.output.tabs)
  const native = () => state.runtimeKind === 'tauri'
  const nativeMac = () => native() && state.platform === 'mac'
  const isMobile = () => state.navigation.mobileViewport
  const restoring = () => state.restore.phase !== 'idle'
  // The library never flashes in before the saved workspace it would cover.
  const libraryVisible = () => state.libraryVisible && !restoring()
  // While the saved project restores, the workbench keeps its saved shape: sidebars
  // at their widths and the editor with its saved tabs, each region loading in place.
  const plannedProject = () => restoring() && !!state.restore.project
  const projectShown = () => state.hasProject || plannedProject()
  const sidebarOpening = () => plannedProject() && !state.hasProject
  // Without a saved plan (first launch, another project) the project opens with no shape to show.
  const openingUnplanned = () => restoring() && !state.restore.project
  const mobileSidebar = () => isMobile() && !!state.navigation.mobilePane && !libraryVisible()
  const regionVisible = (region: ShellRegionId) =>
    projectShown() &&
    (isMobile() ? region === 'left' && mobileSidebar() : !!state.navigation.regions[region])
  const hasEditor = () => state.hasEditor || plannedProject()
  const outputVisible = () =>
    hasEditor() &&
    !libraryVisible() &&
    !mobileSidebar() &&
    (isMobile() ? state.navigation.activePanel === 'build' : state.output.open)
  const outputFull = () => outputVisible() && (state.output.maximized || isMobile())
  const editorVisible = () => hasEditor() && !libraryVisible() && !mobileSidebar() && !outputFull()
  // The library is built the first time it is shown, not behind a restoring workspace.
  const libraryMounted = createMemo<boolean>(prev => prev === true || libraryVisible())
  const outputMounted = createMemo<boolean>(prev => prev === true || outputVisible())
  const editorMounted = createMemo<boolean>(prev => prev === true || editorVisible())
  // Latches: once mounted, subtrees stay so state and close animations survive.
  const sidebarMounted = createMemo<boolean>(prev => prev === true || state.hasProject)
  const workflowsMounted = createMemo<boolean>(prev => prev === true || state.workflows.length > 0)
  // Defer non-frame-0 chrome (windows, agent pill, toast host) until after the initial shell paints.
  const [deferredChrome, setDeferredChrome] = createSignal(false, { ownedWrite: true })
  onSettled(() => {
    if (deferredChrome()) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const schedule = () => {
      timer = setTimeout(() => setDeferredChrome(true), 0)
    }
    const raf =
      typeof requestAnimationFrame === 'function' ? requestAnimationFrame(schedule) : undefined
    if (raf === undefined) schedule()
    return () => {
      if (raf !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
      if (timer !== undefined) clearTimeout(timer)
    }
  })
  const summonShortcut = () => (
    <SummonShortcut
      enabled={state.hasProject}
      onSummon={() => commands.runAction('work.summonAgent')}
    />
  )
  const { leftWidth, rightWidth, changeWidth, finishWidth } = useSidebarWidths(state, commands)
  // Theme switches skip their cross-fade until the workspace has restored (applyTheme).
  createEffect(createMemo(restoring), active => {
    if (!active) return
    const root = document.documentElement
    root.dataset.salpRestoring = ''
    return () => {
      delete root.dataset.salpRestoring
    }
  })
  return (
    <ToastApiProvider
      api={{
        add: input => props.host.notifications?.add(input) ?? -1,
        dismiss: id => props.host.notifications?.dismiss(id)
      }}
    >
      <SidebarProvider request={state.sidebar?.focusRequest}>
        <div
          class={s.root}
          style={state.windowStyle as JSX.CSSProperties}
          data-native={native() ? '' : undefined}
          data-native-mac={nativeMac() ? '' : undefined}
          data-mobile={isMobile() ? '' : undefined}
        >
          <ShellTitlebar state={state} commands={commands} />
          <div
            class={s.workbench}
            data-salp-workbench=""
            data-rail-side={state.navigation.railSide ?? 'left'}
          >
            <ActivityBar state={state} commands={commands} />
            <Surface
              as="aside"
              variant="floating"
              class={s.sidebar}
              aria-label="Primary Sidebar"
              style={{ width: `${leftWidth()}px` }}
              hidden={!regionVisible('left')}
            >
              {props.outlets.sidebar}
              <Show when={sidebarOpening()}>
                <LoadingState class={s.regionLoading} variant="fill" label="Opening project…" />
              </Show>
            </Surface>
            <ResizeHandle
              variant="gutter"
              thickness="var(--salp-shell-gap)"
              class={s.sidebarResizer}
              label="Resize primary sidebar"
              value={leftWidth()}
              min={0}
              max={640}
              onValueChange={value => changeWidth('left', value)}
              onResizeEnd={value => finishWidth('left', value)}
              hidden={!regionVisible('left') || isMobile()}
              onReset={() => finishWidth('left', 320)}
            />
            <main class={s.main} hidden={mobileSidebar()}>
              {props.outlets.notices}
              <div class={s.surfaces} hidden={outputFull()}>
                <section class={s.surface} aria-label="Project library" hidden={!libraryVisible()}>
                  {props.outlets.library}
                </section>
                <Show when={openingUnplanned()}>
                  <Surface
                    as="section"
                    variant="floating"
                    class={s.surface}
                    aria-label="Opening project"
                  >
                    <LoadingState variant="fill" label="Opening project…" />
                  </Surface>
                </Show>
                <section class={s.editor} aria-label="Editor workspace" hidden={!editorVisible()}>
                  {props.outlets.editor}
                </section>
              </div>
              <ResizeHandle
                variant="gutter"
                thickness="var(--salp-shell-gap)"
                class={s.outputResizer}
                label="Resize output panel"
                orientation="vertical"
                direction={-1}
                value={state.output.size}
                min={120}
                max={480}
                onValueChange={commands.setOutputSize}
                hidden={!outputVisible() || outputFull()}
                onReset={() => commands.setOutputSize(208)}
              />
              <Surface
                as="section"
                variant="floating"
                class={s.output}
                aria-label="Output panel"
                hidden={!outputVisible()}
                style={{
                  height: outputFull() ? '100%' : `${state.output.size}px`,
                  flex: outputFull() ? '1 1 auto' : undefined
                }}
              >
                <header class={s.outputHeader}>
                  <OutputTabs
                    tabs={tabs()}
                    active={state.output.activeTab}
                    onSelect={commands.selectOutputTab}
                  />
                  <div class={s.outputActions}>{props.outlets.outputActions}</div>
                  <ToolbarButton
                    class={s.maximizeOutput}
                    icon={state.output.maximized ? 'minimize-2' : 'maximize-2'}
                    label={
                      state.output.maximized ? 'Restore output panel' : 'Maximize output panel'
                    }
                    variant="ghost"
                    size="xs"
                    onClick={() => commands.setOutputMaximized(!state.output.maximized)}
                  />
                  <ToolbarButton
                    icon="x"
                    label="Close output panel"
                    size="xs"
                    variant="ghost"
                    onClick={() => commands.runAction('work.toggleConsole')}
                  />
                </header>
                <div
                  class={s.outputContent}
                  id="solid-output-content"
                  role="tabpanel"
                  aria-labelledby={
                    state.output.activeTab
                      ? `solid-output-tab-${state.output.activeTab}`
                      : undefined
                  }
                >
                  {props.outlets.output}
                </div>
              </Surface>
            </main>
            <ResizeHandle
              variant="gutter"
              thickness="var(--salp-shell-gap)"
              class={s.sidebarResizer}
              label="Resize secondary sidebar"
              direction={-1}
              value={rightWidth()}
              min={0}
              max={640}
              onValueChange={value => changeWidth('right', value)}
              onResizeEnd={value => finishWidth('right', value)}
              hidden={!regionVisible('right') || isMobile()}
              onReset={() => finishWidth('right', 384)}
            />
            <Surface
              as="aside"
              variant="floating"
              class={s.sidebar}
              aria-label="Secondary Sidebar"
              style={{ width: `${rightWidth()}px` }}
              hidden={!regionVisible('right')}
            >
              {props.outlets.sidebarRight}
              <Show when={sidebarOpening()}>
                <LoadingState class={s.regionLoading} variant="fill" label="Opening project…" />
              </Show>
            </Surface>
          </div>
          <ShellStatusBar state={state} commands={commands} agentDock={setAgentDock} />
          <nav class={s.mobileNavigation} aria-label="Mobile workbench panels">
            <For each={mobile()} keyed={item => item.id}>
              {item => (
                <NavigationButton item={item()} onSelect={commands.selectNavigation} mobile />
              )}
            </For>
          </nav>
          <Show when={editorMounted()}>
            <Portal mount={props.outlets.editor}>
              <EditorWorkspaceView
                workspace={state.editor}
                newFileShortcut={state.shortcuts.newFile}
                runAction={commands.runAction}
              />
            </Portal>
          </Show>
          <Show when={outputMounted()}>
            <Portal mount={props.outlets.output}>
              <Loading>
                <OutputPanels
                  output={state.outputContent}
                  activeTab={state.output.activeTab}
                  visible={outputVisible()}
                  actionsTarget={props.outlets.outputActions}
                />
              </Loading>
            </Portal>
          </Show>
          <Show when={libraryMounted() && props.host.windows}>
            {windows => (
              <Portal mount={props.outlets.library}>
                {/* The Library draws its own panel, which has a hole. */}
                <Loading fallback={<Surface variant="floating" class="h-full" />}>
                  <ProjectLibrary session={windows().session} />
                </Loading>
              </Portal>
            )}
          </Show>
          <Portal mount={props.outlets.notices}>
            <Show when={state.notices}>{notices => <WorkspaceNotices notices={notices()} />}</Show>
          </Portal>
          <Show when={sidebarMounted()}>
            <SidebarPanels state={state} host={props.host} outlets={props.outlets} />
          </Show>
          <Show when={deferredChrome() && props.host.windows} keyed>
            {windows => (
              <Loading>
                <Windows windows={windows} />
              </Loading>
            )}
          </Show>
          <Show when={deferredChrome()}>
            <Show when={props.host.agent?.()} fallback={summonShortcut()}>
              {model => (
                <Loading fallback={summonShortcut()}>
                  <AgentDock model={model()} dock={agentDock()} />
                </Loading>
              )}
            </Show>
          </Show>
          <Show when={deferredChrome() && props.host.notifications}>
            {notifications => (
              <Loading>
                <NotificationToasts notifications={notifications()} />
              </Loading>
            )}
          </Show>
          <Show when={workflowsMounted()}>
            <Loading>
              <WorkflowDialogs requests={state.workflows} onResolve={commands.resolveWorkflow} />
            </Loading>
          </Show>
        </div>
      </SidebarProvider>
    </ToastApiProvider>
  )
}
