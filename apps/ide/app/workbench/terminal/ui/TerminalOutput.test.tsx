import { loadXterm } from '@salplabs/ui'
import { render } from '@solidjs/testing-library'
import { createStore, flush, reconcile } from 'solid-js'
import { describe, expect, it, vi } from 'vitest'
import { OutputContext, type OutputPanel } from '~/workbench/output/ui/OutputContext'
import TerminalOutput from './TerminalOutput'

let terminal: InstanceType<Awaited<ReturnType<typeof loadXterm>>['Terminal']> | undefined
const writes: string[] = []
let type: (data: string) => void = () => undefined
vi.mock('@salplabs/ui', async original => ({
  ...(await original<typeof import('@salplabs/ui')>()),
  Terminal: (props: {
    onReady?: (controller: unknown) => void
    onData?: (data: string) => void
  }) => {
    type = data => props.onData?.(data)
    queueMicrotask(() =>
      props.onReady?.({
        write: (data: string) => {
          writes.push(data)
          terminal?.write(data)
        },
        reset: () => terminal?.reset(),
        clear: vi.fn(),
        focus: vi.fn(),
        fit: vi.fn(),
        writeln: vi.fn(),
        raw: () => null
      })
    )
    return <div role="group" aria-label="Native terminal" />
  }
}))

const panel = (terminal: object, commands: object = {}, toolbar?: HTMLElement) =>
  ({
    host: {
      terminal: new Proxy(terminal, {
        get: (state, key) => Reflect.get(commands, key) ?? Reflect.get(state, key)
      })
    },
    active: () => true,
    toolbar: () => toolbar
  }) as unknown as OutputPanel

describe('terminal output sync', () => {
  async function mountSessions(output = 'hello', actionsTarget?: HTMLElement) {
    const session = {
      id: 'one',
      label: 'T',
      shell: 'zsh',
      cwd: '/p',
      output,
      outputStart: 0,
      state: 'running' as const,
      error: null
    }
    const [store, setStore] = createStore({
      available: true,
      sessions: [session, { ...session, id: 'two', cwd: '/q' }],
      activeSessionId: 'one',
      creating: false,
      error: null
    })
    const send = vi.fn()
    const commands = { send, interrupt: vi.fn(), clear: vi.fn() }
    const view = render(() => (
      <OutputContext value={panel(store, commands, actionsTarget)}>
        <TerminalOutput />
      </OutputContext>
    ))
    await Promise.resolve()
    flush()
    return { view, send, setStore }
  }

  it('keeps drafts and command history local to each shell', async () => {
    const { view, send, setStore } = await mountSessions()
    type('first\rdraft')
    send.mockClear()
    setStore(draft => {
      draft.activeSessionId = 'two'
    })
    flush()
    type('\r')
    type('\u001b[A')
    type('\r')
    expect(send).not.toHaveBeenCalled()
    setStore(draft => {
      draft.activeSessionId = 'one'
    })
    flush()
    type('\r')
    expect(send).toHaveBeenCalledExactlyOnceWith('draft')
    view.unmount()
  })

  it.each(['Ctrl+L', 'toolbar', 'batched input'])(
    'clears local interrupts with %s before the shell has output',
    async action => {
      const { Terminal } = await loadXterm()
      const term = new Terminal()
      terminal = term
      const actions = document.createElement('div')
      document.body.append(actions)
      const { view } = await mountSessions('', actions)
      const drain = () => new Promise<void>(resolve => term.write('', resolve))
      const row = (index: number) => term.buffer.active.getLine(index)?.translateToString(true)
      try {
        type('old-draft')
        if (action === 'batched input') type('\u0003new-draft\u000c')
        else {
          type('\u0003')
          type('new-draft')
          flush()
          await drain()
          expect(row(0)).toContain('old-draft^C')
          if (action === 'Ctrl+L') type('\u000c')
          else {
            const clear = actions.querySelector<HTMLButtonElement>('[aria-label="Clear Terminal"]')!
            expect(clear.disabled).toBe(false)
            clear.click()
          }
        }
        flush()
        await drain()
        expect(row(0)).toContain('new-draft')
        expect(row(1)).toBe('')
      } finally {
        view.unmount()
        actions.remove()
        term.dispose()
        terminal = undefined
      }
    }
  )

  it('clears queued output once and keeps the local input and subsequent interrupt', async () => {
    const { Terminal } = await loadXterm()
    const term = new Terminal()
    terminal = term
    const { view, setStore } = await mountSessions()
    const drain = () => new Promise<void>(resolve => term.write('', resolve))
    const row = (index: number) => term.buffer.active.getLine(index)?.translateToString(true)
    try {
      type('draft')
      setStore(draft => {
        const session = draft.sessions[0]!
        session.outputStart = session.output.length
        session.output = ''
      })
      flush()
      await drain()
      expect(row(0)).toContain('draft')
      type('\u0003')
      await drain()
      setStore(draft => {
        draft.sessions[0]!.output = 'next'
      })
      flush()
      await drain()
      expect(row(0)).toContain('^C')
      expect(row(1)).toBe('next')
    } finally {
      view.unmount()
      term.dispose()
      terminal = undefined
    }
  })

  it('shows a line break once when the shell sends it apart from its line', async () => {
    const { Terminal } = await loadXterm()
    const term = new Terminal({ convertEol: true })
    terminal = term
    const { view, setStore } = await mountSessions('')
    const row = (index: number) => term.buffer.active.getLine(index)?.translateToString(true)
    try {
      for (const chunk of ['version', '\r\n', 'copyright', '\r\n\r\n', 'end\r\n']) {
        setStore(draft => {
          draft.sessions[0]!.output += chunk
        })
        flush()
      }
      await new Promise<void>(resolve => term.write('', resolve))
      expect([0, 1, 2, 3].map(row)).toEqual(['version', 'copyright', '', 'end'])
      expect(row(4)).toContain('p $')
    } finally {
      view.unmount()
      term.dispose()
      terminal = undefined
    }
  })

  it('places the caret before an entire emoji in xterm', async () => {
    const { Terminal } = await loadXterm()
    const term = new Terminal()
    terminal = term
    const { view } = await mountSessions()
    try {
      type('echo ')
      await new Promise<void>(resolve => term.write('', resolve))
      const before = term.buffer.active.cursorX
      type('😀')
      type('\u001b[D')
      await new Promise<void>(resolve => term.write('', resolve))
      expect(term.buffer.active.cursorX).toBe(before)
    } finally {
      view.unmount()
      term.dispose()
      terminal = undefined
    }
  })

  function runningTerminal() {
    const session = {
      id: 'one',
      label: 'T',
      shell: 'zsh',
      cwd: '/p',
      output: '',
      outputStart: 0,
      state: 'running' as const,
      error: null
    }
    const state = {
      available: true,
      sessions: [session],
      activeSessionId: 'one',
      creating: false,
      error: null
    }
    return { session, state }
  }
  it('writes new output when a reconciled store updates the session in place', async () => {
    writes.length = 0
    const { session, state } = runningTerminal()
    const [store, setStore] = createStore(state)
    const view = render(() => (
      <OutputContext value={panel(store)}>
        <TerminalOutput />
      </OutputContext>
    ))
    await Promise.resolve()
    flush()
    setStore(
      reconcile(
        { ...state, sessions: [{ ...session, output: 'file.txt\n', outputStart: 0 }] },
        'id'
      )
    )
    flush()
    expect(writes.join('')).toContain('file.txt')
    view.unmount()
  })

  it('turns Ctrl+C into a session interrupt instead of shell input', async () => {
    writes.length = 0
    const { state } = runningTerminal()
    const terminal = { interrupt: vi.fn(), send: vi.fn(), write: vi.fn() }
    const view = render(() => (
      <OutputContext value={panel(state, terminal)}>
        <TerminalOutput />
      </OutputContext>
    ))
    await Promise.resolve()
    flush()
    type('half a comm')
    type('\u0003')
    expect(terminal.interrupt).toHaveBeenCalledExactlyOnceWith()
    expect(terminal.write).not.toHaveBeenCalled()
    expect(writes.join('')).toContain('^C')
    type('\r')
    expect(terminal.send).not.toHaveBeenCalled() // the interrupted draft is discarded
    view.unmount()
  })
})
