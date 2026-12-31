import { createSignal, flush } from 'solid-js'
import { render } from '@solidjs/web'
import { describe, expect, it, vi } from 'vitest'
import { createWorkbenchHost, initialWorkbenchState, type WorkbenchState } from '../runtime/host'
import { controlsDialog } from '~/workbench/panels/controlsDialog'
import { ShellStatusBar } from './ShellStatusBar'

function mountStatusBar(patch: Partial<WorkbenchState>) {
  const host = createWorkbenchHost()
  const commands = { selectOutputTab: vi.fn(), showLanguageLog: vi.fn(), runAction: vi.fn() }
  Object.assign(host.commands, commands)
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(
    () => (
      <ShellStatusBar
        state={{ ...initialWorkbenchState(), hasProject: true, ...patch }}
        host={host}
      />
    ),
    root
  )
  flush()
  return {
    root,
    commands,
    dispose() {
      dispose()
      root.remove()
    }
  }
}

describe('shell status bar', () => {
  it('opens the language server panel from the LSP badge and drops the old text and build badges', () => {
    const view = mountStatusBar({
      status: { ...initialWorkbenchState().status, languageStatus: 'ready', language: 'json' }
    })
    try {
      expect(view.root.textContent).toContain('LSP')
      expect(view.root.textContent).toContain('ready')
      expect(view.root.textContent).not.toContain('json')
      expect(view.root.textContent).not.toContain('Dev')
      view.root.querySelector<HTMLButtonElement>('[aria-label="Language server ready"]')!.click()
      expect(view.commands.showLanguageLog).toHaveBeenCalled()
    } finally {
      view.dispose()
    }
  })

  it('says what the language server does in the place of "ready"', () => {
    const [now, setNow] = createSignal<Partial<WorkbenchState['status']>>({})
    const view = mountStatusBar({
      get status() {
        return { ...initialWorkbenchState().status, languageStatus: 'ready', ...now() } as const
      }
    })
    try {
      const badge = view.root.querySelector<HTMLButtonElement>('.salp-shell-language-status')!
      const look = (status: Partial<WorkbenchState['status']>) => {
        setNow(status)
        flush()
        return [
          badge.getAttribute('aria-label'),
          // The hidden word keeps the width.
          badge.textContent,
          badge.querySelector<HTMLElement>('.salp-shell-status-dot')?.dataset.tone,
          badge.querySelector<HTMLElement>('[data-word]')?.dataset.word
        ]
      }
      const ready = ['Language server ready', 'LSP ready', 'success', undefined]
      expect(look({})).toEqual(ready)
      expect(look({ languageBusy: true })).toEqual([
        'Language server busy',
        'LSP ready',
        'warning',
        'busy'
      ])
      expect(look({ indexing: { percentage: 42 } })).toEqual([
        'Indexing 42%',
        'LSP ready',
        undefined,
        '42%'
      ])
      expect(look({ languageStatus: 'connecting' })).toEqual([
        'Language server connecting',
        'LSP ready',
        undefined,
        '…'
      ])
      expect(look({ languageStatus: 'error' })).toEqual([
        'Language server unavailable',
        'LSP offline',
        'error',
        undefined
      ])
      expect(look({})).toEqual(ready)
    } finally {
      view.dispose()
    }
  })

  it('says when a chord waits for its second key', () => {
    const view = mountStatusBar({ pendingChord: ['Ctrl', 'K'] })
    try {
      expect(view.root.textContent).toContain('Ctrl+K pressed, waiting for the next key…')
    } finally {
      view.dispose()
    }
  })

  it('moves editor hints behind one controls button instead of the footer row', () => {
    const view = mountStatusBar({
      status: {
        ...initialWorkbenchState().status,
        hints: [{ id: 'a', label: 'Pan', keys: ['space', 'drag'] }]
      }
    })
    try {
      expect(view.root.textContent).not.toContain('Pan')
      view.root
        .querySelector<HTMLButtonElement>('[aria-label="Keyboard and mouse controls"]')!
        .click()
      flush()
      expect(document.body.textContent).toContain('Keyboard and mouse')
      expect(document.body.textContent).toContain('Pan')
    } finally {
      controlsDialog.set(false)
      view.dispose()
    }
  })

  it('shows the server badge only while the server runs and the terminal badge with sessions', () => {
    const idle = mountStatusBar({})
    expect(idle.root.querySelector('.salp-shell-server-status')).toBeNull()
    idle.dispose()
    const outputContent = {
      host: {
        server: { status: { state: 'running' } },
        terminal: {
          sessions: [
            { id: 'a', state: 'running', output: '', outputStart: 0 },
            { id: 'b', state: 'running', output: '', outputStart: 0 }
          ]
        }
      }
    } as unknown as WorkbenchState['outputContent']
    const view = mountStatusBar({ outputContent })
    try {
      view.root.querySelector<HTMLButtonElement>('.salp-shell-server-status')!.click()
      expect(view.commands.selectOutputTab).toHaveBeenCalledWith('server')
      view.root.querySelector<HTMLButtonElement>('.salp-shell-terminal-status')!.click()
      expect(view.commands.selectOutputTab).toHaveBeenCalledWith('terminal')
      expect(view.root.querySelector('.salp-shell-terminal-status')!.textContent).toBe('2')
    } finally {
      view.dispose()
    }
  })

  it('shows server progress and failure instead of hiding the badge', () => {
    const progress = mountStatusBar({
      outputContent: {
        host: {
          server: { status: { state: 'starting', addresses: [] } },
          terminal: { sessions: [] }
        }
      } as unknown as WorkbenchState['outputContent']
    })
    expect(progress.root.querySelector('.salp-shell-server-status')!.textContent).toContain(
      'Server starting…'
    )
    progress.dispose()
    const failed = mountStatusBar({
      outputContent: {
        host: { server: { status: { state: 'failed', addresses: [] } }, terminal: { sessions: [] } }
      } as unknown as WorkbenchState['outputContent']
    })
    expect(failed.root.querySelector('.salp-shell-server-status')!.textContent).toContain(
      'Server failed'
    )
    failed.dispose()
  })

  it('shows the port of a running server', () => {
    const view = mountStatusBar({
      outputContent: {
        host: {
          server: { status: { state: 'running', addresses: ['192.168.1.5:19132'] } },
          terminal: { sessions: [] }
        }
      } as unknown as WorkbenchState['outputContent']
    })
    try {
      expect(view.root.querySelector('.salp-shell-server-status')!.textContent).toBe('Server:19132')
    } finally {
      view.dispose()
    }
  })

  it('reports build progress, failure and age, opening the Build panel on click', () => {
    const base = initialWorkbenchState().build
    const busy = mountStatusBar({ build: { ...base, busy: true, phase: 'building' } })
    expect(busy.root.querySelector('.salp-shell-build-status')!.textContent).toContain('Building…')
    busy.dispose()
    const failed = mountStatusBar({ build: { ...base, phase: 'error' } })
    expect(failed.root.querySelector('.salp-shell-build-status')!.textContent).toContain(
      'Build failed'
    )
    failed.dispose()
    const done = mountStatusBar({
      build: { ...base, phase: 'success', finishedAt: Date.now() - 125_000 }
    })
    try {
      const badge = done.root.querySelector<HTMLButtonElement>('.salp-shell-build-status')!
      expect(badge.textContent).toContain('Built 2m ago')
      badge.click()
      expect(done.commands.selectOutputTab).toHaveBeenCalledWith('compiler')
    } finally {
      done.dispose()
    }
    const exported = mountStatusBar({
      build: {
        ...base,
        // A cancelled rebuild leaves the download as it was.
        phase: 'cancelled',
        exports: true,
        exported: { at: Date.now() - 125_000, outdated: false }
      }
    })
    expect(exported.root.querySelector('.salp-shell-build-status')!.textContent).toContain(
      'Exported 2m ago'
    )
    exported.dispose()
    const outdated = mountStatusBar({
      build: {
        ...base,
        phase: 'success',
        finishedAt: Date.now(),
        exports: true,
        exported: { at: Date.now() - 125_000, outdated: true }
      }
    })
    const stale = outdated.root.querySelector('.salp-shell-build-status')!
    expect(stale.textContent?.trim()).toBe('Export outdated')
    expect(stale.getAttribute('aria-label')).toBe(
      'Export outdated, exported 2m ago, open build panel'
    )
    outdated.dispose()
    const idle = mountStatusBar({})
    expect(idle.root.querySelector('.salp-shell-build-status')).toBeNull()
    idle.dispose()
  })

  it('shows watch mode compactly: beside the last build, or alone before one', () => {
    const base = initialWorkbenchState().build
    const built = mountStatusBar({
      build: { ...base, phase: 'success', finishedAt: Date.now() - 125_000, watching: true }
    })
    const badge = built.root.querySelector<HTMLButtonElement>('.salp-shell-build-status')!
    expect(badge.textContent).toContain('Built 2m ago')
    expect(badge.getAttribute('aria-label')).toBe(
      'Built 2m ago, watching for changes, open build panel'
    )
    expect(badge.querySelector('.salp-shell-build-watching')).not.toBeNull()
    built.dispose()
    // After opening a project or switching profiles: nothing built yet.
    const waiting = mountStatusBar({ build: { ...base, watching: true } })
    expect(waiting.root.querySelector('.salp-shell-build-status')!.textContent?.trim()).toBe(
      'Watching'
    )
    waiting.dispose()
  })

  it('says what live reload needs only while it needs something', () => {
    const idle = mountStatusBar({})
    expect(idle.root.querySelector('.salp-shell-connect-minecraft')).toBeNull()
    idle.dispose()
    const waiting = mountStatusBar({
      connectMinecraft: { label: 'Reload this world?', action: 'work.connectMinecraft' }
    })
    const button = waiting.root.querySelector<HTMLButtonElement>('.salp-shell-connect-minecraft')!
    expect(button.textContent?.trim()).toBe('Reload this world?')
    button.click()
    expect(waiting.commands.runAction).toHaveBeenCalledWith('work.connectMinecraft')
    waiting.dispose()
    const changed = mountStatusBar({
      connectMinecraft: { label: 'Reload World', action: 'work.reloadMinecraft' }
    })
    changed.root.querySelector<HTMLButtonElement>('.salp-shell-connect-minecraft')!.click()
    expect(changed.commands.runAction).toHaveBeenCalledWith('work.reloadMinecraft')
    changed.dispose()
  })

  it('offers to leave the world only while one is open', () => {
    const closed = mountStatusBar({})
    expect(closed.root.querySelector('.salp-shell-leave-world')).toBeNull()
    closed.dispose()
    const open = mountStatusBar({ canLeaveWorld: true })
    open.root.querySelector<HTMLButtonElement>('.salp-shell-leave-world')!.click()
    expect(open.commands.runAction).toHaveBeenCalledWith('work.leaveMinecraftWorld')
    open.dispose()
  })
})
