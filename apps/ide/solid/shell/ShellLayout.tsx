import { WorkspaceNotices } from '../notices/WorkspaceNotices'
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
import { SolidEditorWorkspace } from '../editor/SolidEditorWorkspace'
import { LoadingState, ResizeHandle, Surface, ToastApiProvider, ToolbarButton } from '@salpland/ui'
import type { ShellRegionId } from '@salpland/ide-core/layout'
import type { WorkbenchHost, WorkbenchOutlets } from '../runtime/host'
import { SolidSidebarProvider } from '../sidebar/SidebarContext'
import { NativeSidebarPanels } from '../sidebar/NativeSidebarPanels'
import { SummonShortcut } from '../agent/summonShortcut'
import { ActivityBar, NavigationButton } from './ActivityBar'
import { ShellTitlebar } from './ShellTitlebar'
import { ShellStatusBar } from './ShellStatusBar'
import { OutputTabs } from './OutputTabs'
import { useSidebarWidths } from './useSidebarWidths'
import { shellStyles as s } from './shell.styles'
import '../shell.css'

const NativeNotifications = lazy(() =>
  import('../notifications/NativeNotifications').then(m => ({ default: m.NativeNotifications }))
)
const NativeAgent = lazy(() =>
  import('../agent/NativeAgent').then(m => ({ default: m.NativeAgent }))
)
const loadProjectLibrary = () =>
  import('../library/ProjectLibrary').then(m => ({ default: m.ProjectLibrary }))
const ProjectLibrary = lazy(loadProjectLibrary)
// Hub-first boots (no remembered workspace) show the library first: fetch it now.
try {
  if (!localStorage.getItem('salp-last-workspace-id'))
    void ProjectLibrary.preload().catch(() => undefined)
} catch {
  // Restricted storage: the library loads when it is first shown.
}
const NativeWindows = lazy(() =>
  import('../windows/NativeWindows').then(m => ({ default: m.NativeWindows }))
)
const NativeOutput = lazy(() =>
  import('../output/NativeOutput').then(m => ({ default: m.NativeOutput }))
)
const WorkflowDialogs = lazy(() =>
  import('../workflows/WorkflowDialogs').then(m => ({ default: m.WorkflowDialogs }))
)

export function SolidShell(props: { host: WorkbenchHost; outlets: WorkbenchOutlets }) {
  const { state } = props.host
  const snapshot = () => state
  const [agentDock, setAgentDock] = createSignal<HTMLElement | null>(null, { ownedWrite: true })
  const commands = props.host.commands
  const mobile = createMemo(() => snapshot().navigation.mobile)
  const tabs = createMemo(() => snapshot().output.tabs)
  const native = () => snapshot().runtimeKind === 'tauri'
  const nativeMac = () => native() && snapshot().platform === 'mac'
  const isMobile = () => snapshot().navigation.mobileViewport
  const restoring = () => snapshot().restore.phase !== 'idle'
  // The library never flashes in before the saved workspace it would cover.
  const libraryVisible = () => snapshot().library.visible && !restoring()
  // While the saved project restores, the workbench keeps its saved shape: sidebars
  // at their widths and the editor with its saved tabs, each region loading in place.
  const plannedProject = () => restoring() && !!snapshot().restore.project
  const projectShown = () => snapshot().hasProject || plannedProject()
  const sidebarOpening = () => plannedProject() && !snapshot().hasProject
  // Without a saved plan (first launch, another project) the project opens with no shape to show.
  const openingUnplanned = () => restoring() && !snapshot().restore.project
  const mobileSidebar = () => isMobile() && !!snapshot().navigation.mobilePane && !libraryVisible()
  const regionVisible = (region: ShellRegionId) =>
    projectShown() &&
    (isMobile() ? region === 'left' && mobileSidebar() : !!snapshot().navigation.regions[region])
  const hasEditor = () => snapshot().hasEditor || plannedProject()
  const outputVisible = () =>
    hasEditor() &&
    !libraryVisible() &&
    !mobileSidebar() &&
    (isMobile() ? snapshot().navigation.activePanel === 'build' : snapshot().output.open)
  const outputFull = () => outputVisible() && (snapshot().output.maximized || isMobile())
  const editorVisible = () => hasEditor() && !libraryVisible() && !mobileSidebar() && !outputFull()
  // The library is built the first time it is shown, not behind a restoring workspace.
  const libraryMounted = createMemo<boolean>(
    prev => prev === true || (snapshot().ready && libraryVisible())
  )
  const outputMounted = createMemo<boolean>(prev => prev === true || outputVisible())
  const editorMounted = createMemo<boolean>(prev => prev === true || editorVisible())
  // Latches: once mounted, subtrees stay so state and close animations survive.
  const sidebarMounted = createMemo<boolean>(prev => prev === true || snapshot().hasProject)
  const workflowsMounted = createMemo<boolean>(
    prev => prev === true || snapshot().workflows.length > 0
  )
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
    <SummonShortcut enabled={snapshot().hasProject} onSummon={() => commands.summonAgent()} />
  )
  const { leftWidth, rightWidth, changeWidth, finishWidth } = useSidebarWidths(state, commands)
  // Theme switches skip their cross-fade until the workspace has restored (applyIdeTheme).
  createEffect(
    createMemo(() => restoring() || !snapshot().ready),
    active => {
      if (!active) return
      const root = document.documentElement
      root.dataset.salpRestoring = ''
      return () => {
        delete root.dataset.salpRestoring
      }
    }
  )
  return (
    <ToastApiProvider
      api={{
        add: input => props.host.getNotifications?.()?.add(input) ?? -1,
        dismiss: id => props.host.getNotifications?.()?.dismiss(id)
      }}
    >
      <SolidSidebarProvider request={snapshot().sidebar?.focusRequest}>
        <div
          class={s.root}
          style={snapshot().windowStyle as JSX.CSSProperties}
          data-native={native() ? '' : undefined}
          data-native-mac={nativeMac() ? '' : undefined}
          data-mobile={isMobile() ? '' : undefined}
        >
          <ShellTitlebar state={state} host={props.host} />
          <div
            class={s.workbench}
            data-salp-workbench=""
            data-rail-side={snapshot().navigation.railSide ?? 'left'}
          >
            <ActivityBar state={state} host={props.host} />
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
                <Surface
                  as="section"
                  variant="floating"
                  class={s.surface}
                  aria-label="Project library"
                  hidden={!libraryVisible()}
                >
                  {props.outlets.library}
                </Surface>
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
                value={snapshot().output.size}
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
                  height: outputFull() ? '100%' : `${snapshot().output.size}px`,
                  flex: outputFull() ? '1 1 auto' : undefined
                }}
              >
                <header class={s.outputHeader}>
                  <OutputTabs
                    tabs={tabs()}
                    active={snapshot().output.activeTab}
                    host={props.host}
                  />
                  <div class={s.outputActions}>{props.outlets.outputActions}</div>
                  <ToolbarButton
                    class={s.maximizeOutput}
                    icon={snapshot().output.maximized ? 'minimize-2' : 'maximize-2'}
                    label={
                      snapshot().output.maximized ? 'Restore output panel' : 'Maximize output panel'
                    }
                    variant="ghost"
                    size="xs"
                    onClick={() => commands.setOutputMaximized(!snapshot().output.maximized)}
                  />
                  <ToolbarButton
                    icon="x"
                    label="Close output panel"
                    size="xs"
                    variant="ghost"
                    onClick={commands.toggleOutput}
                  />
                </header>
                <div
                  class={s.outputContent}
                  id="solid-output-content"
                  role="tabpanel"
                  aria-labelledby={
                    snapshot().output.activeTab
                      ? `solid-output-tab-${snapshot().output.activeTab}`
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
          <ShellStatusBar state={state} host={props.host} agentDock={setAgentDock} />
          <nav class={s.mobileNavigation} aria-label="Mobile workbench panels">
            <For each={mobile()} keyed={item => item.id}>
              {item => <NavigationButton item={item()} host={props.host} mobile />}
            </For>
          </nav>
          <Show when={editorMounted()}>
            <Portal mount={props.outlets.editor}>
              <SolidEditorWorkspace workspace={snapshot().editor} runAction={commands.runAction} />
            </Portal>
          </Show>
          <Show when={outputMounted()}>
            <Portal mount={props.outlets.output}>
              <Loading>
                <NativeOutput
                  output={snapshot().ready ? snapshot().outputContent : null}
                  activeTab={snapshot().output.activeTab}
                  visible={outputVisible()}
                  actionsTarget={props.outlets.outputActions}
                />
              </Loading>
            </Portal>
          </Show>
          <Show when={libraryMounted() && props.host.getWindows?.()}>
            {windows => (
              <Portal mount={props.outlets.library}>
                <Loading>
                  <ProjectLibrary page={windows().page} />
                </Loading>
              </Portal>
            )}
          </Show>
          <Portal mount={props.outlets.notices}>
            <Show when={snapshot().notices}>
              {notices => <WorkspaceNotices notices={notices()} />}
            </Show>
          </Portal>
          <Show when={sidebarMounted()}>
            <NativeSidebarPanels state={state} host={props.host} outlets={props.outlets} />
          </Show>
          <Show when={deferredChrome() && snapshot().ready && props.host.getWindows?.()} keyed>
            {windows => (
              <Loading>
                <NativeWindows windows={windows} />
              </Loading>
            )}
          </Show>
          <Show when={deferredChrome() && snapshot().ready}>
            <Show when={props.host.getAgent?.()} fallback={summonShortcut()}>
              {model => (
                <Loading fallback={summonShortcut()}>
                  <NativeAgent model={model()} dock={agentDock()} />
                </Loading>
              )}
            </Show>
          </Show>
          <Show when={deferredChrome() && snapshot().ready && props.host.getNotifications?.()}>
            {notifications => (
              <Loading>
                <NativeNotifications notifications={notifications()} />
              </Loading>
            )}
          </Show>
          <Show when={workflowsMounted()}>
            <Loading>
              <WorkflowDialogs
                requests={snapshot().workflows}
                onResolve={commands.resolveWorkflow}
              />
            </Loading>
          </Show>
        </div>
      </SolidSidebarProvider>
    </ToastApiProvider>
  )
}
