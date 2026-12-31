import { TaskProgress } from './TaskProgress'
import { createEffect, createMemo, createSignal, Show } from 'solid-js'
import { Button, Icon, Kbd, Spinner, ToolbarButton, Tooltip } from '@salplabs/ui'
import { controlsDialog } from '~/workbench/panels/controlsDialog'
import type { WorkbenchHost, WorkbenchState } from '../runtime/host'
import { ControlsDialog } from './ControlsDialog'
import { relativeAge, serverPort } from './statusFormat'
import { shellStyles as s } from './shell.styles'

const serverBusyLabel = {
  installing: 'Installing…',
  starting: 'Starting…',
  stopping: 'Stopping…'
} as const

function languageLabel(snapshot: WorkbenchState): string {
  if (snapshot.status.indexing?.label) return snapshot.status.indexing.label
  if (snapshot.status.indexing)
    return snapshot.status.indexing.percentage == null
      ? 'Indexing…'
      : `Indexing ${snapshot.status.indexing.percentage}%`
  return {
    ready: snapshot.status.languageBusy ? 'Language server busy' : 'Language server ready',
    connecting: 'Language server connecting',
    recovering: 'Language server recovering',
    error: 'Language server unavailable',
    idle: 'Language server idle'
  }[snapshot.status.languageStatus]
}

/** Room for the digits of a position. It only changes in long files and lines. */
function digitsOf(cursor: { line: number; column: number } | null | undefined): number {
  if (!cursor) return 0
  return Math.max(4, `${cursor.line}`.length) + Math.max(2, `${cursor.column}`.length)
}

/** `agentDock` receives the slot the agent activity pill morphs out of. */
export function ShellStatusBar(props: {
  state: WorkbenchState
  host: WorkbenchHost
  agentDock?: (element: HTMLElement) => void
}) {
  const snapshot = () => props.state
  const commands = props.host.commands
  const hints = createMemo(() => snapshot().status.hints)
  const server = () => snapshot().outputContent?.host.server.status
  const serverState = () => server()?.state
  const terminals = () => snapshot().outputContent?.host.terminal.sessions ?? []
  const liveTerminals = () =>
    terminals().filter(session => session.state === 'running' || session.state === 'starting')
      .length
  const failedTerminal = () => terminals().some(session => session.state === 'error')
  const terminalOutput = createMemo(() =>
    terminals().reduce((total, session) => total + session.outputStart + session.output.length, 0)
  )
  const [terminalActive, setTerminalActive] = createSignal(false)
  let terminalPrimed = false
  createEffect(terminalOutput, () => {
    if (!terminalPrimed) {
      terminalPrimed = true
      return
    }
    setTerminalActive(true)
    const timer = setTimeout(() => setTerminalActive(false), 1500)
    return () => clearTimeout(timer)
  })
  const [now, setNow] = createSignal(Date.now())
  createEffect(
    () => [snapshot().build.finishedAt, snapshot().build.exported?.at] as const,
    times => {
      if (!times.some(Boolean)) return
      setNow(Date.now())
      const timer = setInterval(() => setNow(Date.now()), 15_000)
      return () => clearInterval(timer)
    }
  )
  const buildState = () => {
    const { busy, phase, finishedAt, watching, exported } = snapshot().build
    if (!snapshot().hasProject) return null
    if (busy) return { tone: 'busy' as const, label: phase === 'saving' ? 'Saving…' : 'Building…' }
    if (phase === 'error') return { tone: 'error' as const, label: 'Build failed', watching }
    // The download is what gets played, whatever became of builds since.
    if (exported)
      return exported.outdated
        ? {
            tone: 'warning' as const,
            label: 'Export outdated',
            hint: `Exported ${relativeAge(now() - exported.at)}`,
            watching
          }
        : {
            tone: 'success' as const,
            label: `Exported ${relativeAge(now() - exported.at)}`,
            watching
          }
    if (phase === 'success' && finishedAt)
      return {
        tone: 'success' as const,
        label: `Built ${relativeAge(now() - finishedAt)}`,
        watching
      }
    // Nothing built yet, or the profile changed since: saves will build.
    if (watching) return { tone: 'watching' as const, label: 'Watching', watching }
    return null
  }
  const languageStatus = () => snapshot().status.languageStatus
  const languageTone = () =>
    languageStatus() === 'ready'
      ? snapshot().status.languageBusy
        ? 'warning'
        : 'success'
      : languageStatus() === 'error'
        ? 'error'
        : languageStatus() === 'idle'
          ? undefined
          : 'warning'
  const languageButtonTone = () =>
    languageTone() === 'error' ? 'danger' : languageTone() === 'warning' ? 'warning' : undefined
  const languageBusy = () =>
    !!snapshot().status.indexing ||
    languageStatus() === 'connecting' ||
    languageStatus() === 'recovering'
  const languageText = () => {
    const indexing = snapshot().status.indexing
    if (indexing?.label) return 'Compiling…'
    if (indexing)
      return indexing.percentage == null ? 'Indexing…' : `Indexing ${indexing.percentage}%`
    if (languageStatus() === 'error') return 'LSP offline'
    if (languageStatus() === 'connecting' || languageStatus() === 'recovering')
      return 'LSP starting…'
    return 'LSP'
  }
  return (
    <footer class={s.statusbar} aria-label="Workbench status">
      <TaskProgress />
      <div ref={element => props.agentDock?.(element)} class={s.agentDock} data-agent-dock />
      <div class={s.statusGroup}>
        <Show when={snapshot().dirtyCount}>
          <span class={s.unsaved}>
            <span class={s.statusDot} data-tone="warning" />
            {`${snapshot().dirtyCount} unsaved`}
          </span>
        </Show>
        <Show when={buildState()}>
          {state => (
            <Tooltip
              content={state().hint ?? (state().watching ? 'Watching for changes' : 'Build')}
              trigger={attributes => (
                <Button
                  {...attributes}
                  variant="ghost"
                  size="2xs"
                  class={s.buildStatus}
                  aria-label={`${state().label}${state().hint ? `, ${state().hint?.toLowerCase()}` : ''}${state().watching && state().tone !== 'watching' ? ', watching for changes' : ''}, open build panel`}
                  onClick={() => commands.selectOutputTab('compiler')}
                  leading={
                    state().tone === 'busy' ? (
                      <Spinner size="xs" />
                    ) : state().tone === 'watching' ? (
                      <Icon name="eye" size={12} class={s.buildWatching} />
                    ) : (
                      <span class={s.statusDot} data-tone={state().tone} />
                    )
                  }
                  trailing={
                    state().watching && state().tone !== 'watching' ? (
                      <Icon name="eye" size={12} class={s.buildWatching} />
                    ) : undefined
                  }
                  label={state().label}
                />
              )}
            />
          )}
        </Show>
        <Show when={snapshot().connectMinecraft}>
          {attention => (
            <Tooltip
              content="Live reload"
              trigger={attributes => (
                <Button
                  {...attributes}
                  variant="ghost"
                  size="2xs"
                  class={s.connectMinecraft}
                  aria-label={`${attention().label} (live reload)`}
                  onClick={() => commands.runAction(attention().action)}
                  label={attention().label}
                />
              )}
            />
          )}
        </Show>
        <Show when={snapshot().canLeaveWorld}>
          <Tooltip
            content="Back to menu"
            trigger={attributes => (
              <Button
                {...attributes}
                variant="ghost"
                size="2xs"
                class={s.leaveWorld}
                aria-label="Leave World in Minecraft"
                onClick={() => commands.runAction('work.leaveMinecraftWorld')}
                label="Leave World"
              />
            )}
          />
        </Show>
        <Show when={serverState() === 'running' && server()?.needsRestart}>
          <Tooltip
            content="Live reload"
            trigger={attributes => (
              <Button
                {...attributes}
                variant="ghost"
                size="2xs"
                class={s.restartServer}
                aria-label="Restart Server (live reload)"
                onClick={() => commands.runAction('work.dedicatedServer.restart')}
                label="Restart Server"
              />
            )}
          />
        </Show>
        <Show when={serverState() && serverState() !== 'stopped'}>
          <Tooltip
            content="Server"
            trigger={attributes => (
              <Button
                {...attributes}
                variant="ghost"
                size="2xs"
                class={s.serverStatus}
                aria-label={`Dedicated server ${serverState()}, open server panel`}
                onClick={() => commands.selectOutputTab('server')}
                leading={
                  <Show
                    when={serverState() === 'running' || serverState() === 'failed'}
                    fallback={<Spinner size="xs" />}
                  >
                    <span
                      class={s.statusDot}
                      data-tone={serverState() === 'running' ? 'success' : 'error'}
                    />
                  </Show>
                }
                children={
                  <Show
                    when={serverState() === 'running'}
                    fallback={
                      serverState() === 'failed'
                        ? 'Server failed'
                        : `Server ${serverBusyLabel[serverState() as keyof typeof serverBusyLabel]?.toLowerCase() ?? ''}`.trim()
                    }
                  >
                    Server
                    <Show when={serverPort(server()?.addresses)}>
                      {port => <span class={s.statusMuted}>{`:${port()}`}</span>}
                    </Show>
                  </Show>
                }
              />
            )}
          />
        </Show>
        <Show when={liveTerminals() || failedTerminal()}>
          <Tooltip
            content="Terminal"
            trigger={attributes => (
              <Button
                {...attributes}
                variant="ghost"
                size="2xs"
                class={s.terminalStatus}
                data-live={terminalActive() || undefined}
                aria-label={`${liveTerminals()} running ${liveTerminals() === 1 ? 'terminal' : 'terminals'}${failedTerminal() ? ', one failed' : ''}, open terminal panel`}
                onClick={() => commands.selectOutputTab('terminal')}
                icon="square-terminal"
                children={
                  <span class={s.statusLabel}>
                    {liveTerminals()}
                    <Show when={failedTerminal()}>
                      <span class={s.statusDot} data-tone="error" />
                    </Show>
                  </span>
                }
              />
            )}
          />
        </Show>
      </div>
      <span class={s.statusSpacer} />
      <span class={s.pendingChord} aria-live="polite">
        <Show when={snapshot().pendingChord}>
          {keys => (
            <>
              <Kbd size="xs" keys={keys()} /> pressed, waiting for the next key…
            </>
          )}
        </Show>
      </span>
      <div class={s.statusGroup}>
        <Show when={hints().length}>
          <ToolbarButton
            size="2xs"
            class={s.hintsButton}
            icon="keyboard"
            label="Keyboard and mouse controls"
            tooltip="Controls"
            onClick={() => controlsDialog.set(true)}
          />
          <ControlsDialog
            hints={hints()}
            open={controlsDialog.isOpen()}
            onOpenChange={controlsDialog.set}
          />
        </Show>
        <Show when={snapshot().status.cursor}>
          <span class={s.cursor} style={{ '--salp-digits': digitsOf(snapshot().status.cursor) }}>
            {`Ln ${snapshot().status.cursor?.line}, Col ${snapshot().status.cursor?.column}`}
          </span>
        </Show>
      </div>
      <Show when={hints().length || snapshot().status.cursor}>
        <span class={s.statusDivider} aria-hidden="true" />
      </Show>
      <div class={s.statusGroup}>
        <Show when={snapshot().status.branch}>
          <Tooltip
            content="Source control"
            trigger={attributes => (
              <Button
                {...attributes}
                variant="ghost"
                size="2xs"
                class={s.git}
                icon="git-branch"
                onClick={() => commands.runAction('work.sourceControl')}
                children={
                  <span class={s.statusLabel}>
                    {snapshot().status.branch}
                    <Show when={snapshot().status.gitChanges}>
                      <span>{snapshot().status.gitChanges}</span>
                    </Show>
                  </span>
                }
              />
            )}
          />
        </Show>
        <div class={s.problemsRoom}>
          <Tooltip
            content="Show problems"
            trigger={attributes => (
              <Button
                {...attributes}
                variant="ghost"
                size="2xs"
                class={s.problems}
                icon="circle-alert"
                aria-label={`${snapshot().status.problems.errors} errors, ${snapshot().status.problems.warnings} warnings`}
                disabled={!snapshot().hasEditor}
                onClick={commands.showProblems}
                children={
                  <span class={s.statusLabel}>
                    {snapshot().status.problems.errors}
                    <Icon name="triangle-alert" />
                    {snapshot().status.problems.warnings}
                  </span>
                }
              />
            )}
          />
        </div>
        <div class={s.languageRoom}>
          <Tooltip
            content="Language server"
            trigger={attributes => (
              <Button
                {...attributes}
                variant="ghost"
                size="2xs"
                tone={languageButtonTone()}
                class={s.languageStatus}
                aria-label={snapshot().status.languageError ?? languageLabel(snapshot())}
                disabled={!snapshot().hasProject}
                onClick={commands.showLanguageLog}
                leading={
                  <Show
                    when={languageBusy()}
                    fallback={<span class={s.statusDot} data-tone={languageTone()} />}
                  >
                    <Spinner size="xs" />
                  </Show>
                }
                children={
                  <>
                    {languageText()}
                    <Show when={languageStatus() === 'ready' && !snapshot().status.indexing}>
                      <span class={s.languageFull}>
                        {' '}
                        <span class={s.languageWord} data-busy={snapshot().status.languageBusy}>
                          ready
                        </span>
                      </span>
                    </Show>
                  </>
                }
              />
            )}
          />
        </div>
      </div>
    </footer>
  )
}
