import { filesFromDrop } from '../../app/utils/browserOpenedFiles'
import { attachmentPath } from '../../app/workbench/agent/attachmentPaths'
import { dragOnto } from '../../app/workbench/editor/dndTesting'
import { fireEvent, render } from '@solidjs/testing-library'
import { screen, waitFor } from '@testing-library/dom'
import { createSignal, Show } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { whenSettled } from '~/runtime/settled'
import { AgentScope } from './AgentContext'
import { AgentComposer } from './AgentComposer'
import { AgentModelSettings } from './AgentModelSettings'
import { AgentQueue } from './AgentQueue'
import { AgentSummon } from './AgentSummon'
import { AgentSummonPanel } from './AgentSummonPanel'
import { AgentTakes } from './AgentTakes'
import { createKeybindChords } from '../../app/utils/keybindChords'
import { AgentRequests } from './AgentRequests'
import { AgentOutcome } from './AgentOutcome'
import { AgentConnection } from './AgentConnection'
import type {
  AgentAction,
  AgentCommands,
  AgentRun,
  AgentSnapshot,
  AgentThreadView
} from './contracts'

vi.mock('../../app/utils/browserOpenedFiles', async importOriginal => ({
  ...(await importOriginal<typeof import('../../app/utils/browserOpenedFiles')>()),
  filesFromDrop: vi.fn(async () => [])
}))

const settings: AgentSnapshot['defaults'] = {
  provider: 'codex',
  model: 'gpt-6.1-sol',
  effort: 'medium',
  models: [{ value: 'gpt-6.1-sol', label: 'GPT-6.1 Sol' }],
  efforts: ['low', 'medium', 'high', 'xhigh', 'max']
}
function fixture(threadId: string | null, content: () => ReturnType<typeof AgentComposer>) {
  const thread: AgentThreadView = {
    id: 'thread',
    title: 'Local thread',
    settings: { ...settings },
    messages: [],
    draft: 'Steer toward the simpler option',
    mentions: [],
    queue: [
      {
        id: 'queued-intent',
        text: 'Then update the animation',
        context: { activePath: 'BP/entities/deep/fox.json', files: [], selection: null }
      }
    ],
    status: null,
    run: null,
    mode: 'ask',
    parent: null,
    side: false,
    desk: true,
    job: false,
    over: null,
    take: null,
    archived: false,
    updatedAt: 0,
    rest: null,
    waiting: false,
    context: null,
    resumeAt: null,
    suggestion: null,
    reviewing: false,
    kept: false,
    review: null,
    visible: false,
    canSteer: true,
    steering: false
  }
  let accepted: AgentSnapshot = {
    owner: 1,
    canEdit: true,
    native: true,
    testing: null,
    activeId: 'thread',
    deskId: 'thread',
    panelId: null,
    summon: 0,
    defaults: { ...settings },
    newDraft: 'New request',
    newMentions: [],
    threads: [thread],
    providers: [{ id: 'codex', label: 'Codex', available: true, detail: null }],
    hostError: null,
    signingIn: null,
    signInError: '',
    signInUrl: null,
    signInAcceptsCode: false,
    includeActiveFile: false,
    activeFileName: null,
    selection: null,
    webSearch: false,
    activity: 'all',
    limits: {},
    reviewLoading: false,
    reviewError: null,
    icons: {}
  }
  let publish!: (next: AgentSnapshot) => void
  const update = (patch: Partial<AgentSnapshot>) => {
    accepted = { ...accepted, ...patch }
    publish(accepted)
  }
  /** Change the thread's running turn, starting one if none runs. */
  const run = (patch: Partial<AgentRun> = {}) =>
    update({
      threads: accepted.threads.map(thread => ({
        ...thread,
        run: {
          startedAt: Date.now(),
          approval: null,
          approvals: 0,
          question: null,
          questionAnswers: {},
          ...thread.run,
          ...patch
        }
      }))
    })
  const actions = vi.fn(async (_owner: number, action: AgentAction) => {
    if (action.type === 'draft')
      update(
        action.thread
          ? {
              threads: accepted.threads.map(thread =>
                thread.id === action.thread ? { ...thread, draft: action.value } : thread
              )
            }
          : { newDraft: action.value }
      )
    if (action.type === 'questionDraft') run({ questionAnswers: action.answers })
    if (action.type === 'effort')
      update(
        action.thread
          ? {
              threads: accepted.threads.map(thread =>
                thread.id === action.thread
                  ? { ...thread, settings: { ...thread.settings, effort: action.value } }
                  : thread
              )
            }
          : { defaults: { ...accepted.defaults, effort: action.value } }
      )
  })
  const commands: AgentCommands = {
    dispatch: actions,
    showPane: () => () => {},
    listFiles: async () => ['BP/entities/fox.json'],
    listSkills: async () => [],
    threadMenu: () => [],
    requestIcon: vi.fn(),
    readAttachment: async () => null
  }
  const view = render(() => {
    const [state, setState] = createSignal(accepted)
    publish = setState
    return (
      <AgentScope state={state()} commands={commands}>
        {content()}
      </AgentScope>
    )
  })
  return { ...view, actions, commands, update, run, threadId, thread, read: () => accepted }
}
afterEach(() => {
  localStorage.clear()
  vi.mocked(filesFromDrop).mockReset().mockResolvedValue([])
})

const panelProps = {
  threadId: 'thread',
  onThread() {},
  onMinimize() {},
  focusRef() {}
}

describe('shared Agent controls', () => {
  it('stops with Escape, steers with Cmd+Enter and brings earlier prompts back with arrows', async () => {
    const f = fixture('thread', () => <AgentComposer threadId="thread" variant="pane" />)
    await whenSettled()
    const prompt = screen.getByRole('textbox', { name: 'Agent prompt' }) as HTMLTextAreaElement
    f.run()
    await whenSettled()
    fireEvent.keyDown(prompt, { key: 'Enter', metaKey: true })
    expect(f.actions).toHaveBeenLastCalledWith(1, {
      type: 'send',
      thread: 'thread',
      text: 'Steer toward the simpler option',
      now: true
    })
    fireEvent.keyDown(prompt, { key: 'Escape' })
    expect(f.actions).toHaveBeenLastCalledWith(1, { type: 'stop', thread: 'thread' })
    const said = (id: string, text: string) => ({
      id,
      role: 'user' as const,
      parts: [{ type: 'text' as const, text }],
      elapsed: null
    })
    f.update({
      threads: [
        {
          ...f.thread,
          draft: '',
          suggestion: 'Add a spawn rule',
          messages: [said('a', 'First'), said('b', 'Second')]
        }
      ]
    })
    await whenSettled()
    fireEvent.keyDown(prompt, { key: 'Tab' })
    expect(f.actions).toHaveBeenLastCalledWith(1, { type: 'suggestion', thread: 'thread' })
    for (const text of ['Second', 'First']) {
      fireEvent.keyDown(prompt, { key: 'ArrowUp' })
      await whenSettled()
      expect(prompt.value).toBe(text)
    }
    fireEvent.keyDown(prompt, { key: 'ArrowDown' })
    await whenSettled()
    expect(prompt.value).toBe('Second')
  })

  it('attaches pasted images and leaves pasted text to the prompt', async () => {
    const f = fixture('thread', () => <AgentComposer threadId="thread" variant="pane" />)
    await whenSettled()
    const prompt = screen.getByRole('textbox', { name: 'Agent prompt' })
    const pasted = (files: File[], text = '') => ({ files, getData: () => text })
    expect(fireEvent.paste(prompt, { clipboardData: pasted([]) })).toBe(true)
    const image = new File([new Uint8Array([1])], 'shot.png', { type: 'image/png' })
    expect(fireEvent.paste(prompt, { clipboardData: pasted([image], 'Table') })).toBe(true)
    expect(fireEvent.paste(prompt, { clipboardData: pasted([image], 'shot.png') })).toBe(false)
    expect(fireEvent.paste(prompt, { clipboardData: pasted([image]) })).toBe(false)
    expect(f.actions).toHaveBeenLastCalledWith(1, {
      type: 'attachFiles',
      thread: 'thread',
      files: [expect.objectContaining({ name: 'shot.png' })]
    })
  })

  it('approves one command or every later one of the thread', async () => {
    const f = fixture('thread', () => <AgentRequests threadId="thread" />)
    f.run({
      approvals: 2,
      approval: { type: 'permission', requestId: 'one', tool: 'Bash', summary: 'ls' }
    })
    await whenSettled()
    // The Desk and side chats ask every time.
    expect(screen.queryByRole('button', { name: /Full access/ })).toBeNull()
    f.update({ threads: f.read().threads.map(thread => ({ ...thread, desk: false })) })
    await whenSettled()
    fireEvent.click(screen.getByRole('button', { name: /Full access/ }))
    expect(f.actions).toHaveBeenLastCalledWith(
      1,
      expect.objectContaining({
        type: 'permission',
        thread: 'thread',
        request: 'one',
        always: true
      })
    )
  })

  it('shows original attachment filenames in the composer and queued context', async () => {
    const f = fixture('thread', () => (
      <>
        <AgentComposer threadId="thread" variant="pane" />
        <AgentQueue threadId="thread" />
      </>
    ))
    const names = ['reference:blue.png', 'reference.txt ']
    const paths = names.map(attachmentPath)
    f.update({
      threads: [
        {
          ...f.thread,
          mentions: paths,
          queue: [
            { ...f.thread.queue[0]!, context: { activePath: null, files: paths, selection: null } }
          ]
        }
      ]
    })
    await whenSettled()
    // Hints render in place, hidden; count the visible names only.
    const shown = (text: string) =>
      screen.getAllByText(text).filter(element => !element.closest('[role="tooltip"]'))
    expect(shown('reference:blue.png')).toHaveLength(2)
    expect(shown('reference.txt').every(element => element.textContent === 'reference.txt ')).toBe(
      true
    )
    const removeLabels = [
      ...f.container.querySelectorAll('[data-agent-composer] button[aria-label^="Remove "]')
    ].map(element => element.getAttribute('aria-label'))
    expect(removeLabels).toEqual(names.map(name => `Remove ${name}`))
  })

  it.each(['bar', 'pane'] as const)('claims explorer drops in the %s composer', async variant => {
    const f = fixture('thread', () => <AgentComposer threadId="thread" variant={variant} />)
    await whenSettled()
    const prompt = screen.getByRole('textbox', {
      name: variant === 'bar' ? 'Ask the agent' : 'Agent prompt'
    })
    await dragOnto(
      {
        kind: 'explorer',
        path: 'BP/entities/fox.json',
        entryKind: 'file',
        paths: ['BP/entities/fox.json']
      },
      prompt
    )
    expect(f.actions).toHaveBeenCalledWith(1, {
      type: 'mentions',
      thread: 'thread',
      paths: ['BP/entities/fox.json']
    })
    expect(filesFromDrop).not.toHaveBeenCalled()
  })

  it('attaches OS files and ignores a late drop after project replacement', async () => {
    const f = fixture('thread', () => <AgentComposer threadId="thread" variant="pane" />)
    await whenSettled()
    const prompt = screen.getByRole('textbox', { name: 'Agent prompt' })
    const file = {
      id: 'image',
      name: 'reference.png',
      read: async () => new Uint8Array([1]),
      write: async () => {}
    }
    vi.mocked(filesFromDrop).mockResolvedValueOnce([file])
    expect(fireEvent.drop(prompt, { dataTransfer: { types: ['Files'] } })).toBe(false)
    await waitFor(() =>
      expect(f.actions).toHaveBeenCalledWith(1, {
        type: 'attachFiles',
        thread: 'thread',
        files: [file]
      })
    )
    let finish!: (files: (typeof file)[]) => void
    vi.mocked(filesFromDrop).mockReturnValueOnce(
      new Promise(resolve => {
        finish = resolve
      })
    )
    fireEvent.drop(prompt, { dataTransfer: { types: ['Files'] } })
    f.update({ owner: 2 })
    await whenSettled()
    finish([file])
    await whenSettled()
    expect(f.actions.mock.calls.filter(([, action]) => action.type === 'attachFiles')).toHaveLength(
      1
    )
  })

  it.each(['connected', 'setup', 'host error'] as const)(
    'focuses the floating panel on Cmd+I and restores editor focus on Escape with %s',
    async state => {
      const f = fixture('thread', () => (
        <>
          <button>Editor focus target</button>
          <AgentSummon />
        </>
      ))
      if (state === 'setup')
        f.update({
          providers: [{ id: 'codex', label: 'Codex', available: false, detail: 'Not installed' }]
        })
      if (state === 'host error') f.update({ providers: [], hostError: 'Agent host unavailable' })
      await whenSettled()
      const editor = screen.getByRole('button', { name: 'Editor focus target' })
      editor.focus()
      fireEvent.keyDown(editor, { key: 'i', metaKey: true })
      await whenSettled()
      const prompt = (await screen.findByRole('textbox', {
        name: 'Ask the agent'
      })) as HTMLTextAreaElement
      const surface = f.container.querySelector('[data-agent-summon]')!
      expect(prompt.disabled).toBe(state !== 'connected')
      await waitFor(() =>
        state === 'connected'
          ? expect(document.activeElement).toBe(prompt)
          : expect(surface.contains(document.activeElement)).toBe(true)
      )
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
      await whenSettled()
      expect(screen.queryByRole('dialog', { name: 'Ask the agent' })).toBeNull()
      expect(document.activeElement).toBe(editor)
    }
  )

  it.each(['bar', 'pane'] as const)(
    'uses one intent-driven agent in the %s composer and keeps busy sends queued',
    async variant => {
      const f = fixture('thread', () => <AgentComposer threadId="thread" variant={variant} />)
      await whenSettled()
      expect(screen.queryByRole('button', { name: /^Agent mode / })).toBeNull()
      f.run()
      await whenSettled()
      const prompt = screen.getByRole('textbox', {
        name: variant === 'bar' ? 'Ask the agent' : 'Agent prompt'
      })
      fireEvent.keyDown(prompt, { key: 'Enter' })
      expect(f.actions).toHaveBeenLastCalledWith(
        1,
        variant === 'bar'
          ? { type: 'summon', text: 'Steer toward the simpler option' }
          : { type: 'send', thread: 'thread', text: 'Steer toward the simpler option' }
      )
      expect(screen.getByRole('button', { name: 'Queue message' })).toBeTruthy()
      expect(f.actions.mock.calls.some(([, action]) => action.type === 'sendQueuedNow')).toBe(false)
    }
  )

  it('walks through provider sign-in: start, waiting with the page, pasted code and failure', async () => {
    const f = fixture('thread', () => <AgentConnection provider="claude" />)
    f.update({
      providers: [
        { id: 'claude', label: 'Claude Code', available: false, authenticated: false, detail: null }
      ]
    })
    await whenSettled()
    expect(screen.getByText('Sign in to Claude Code')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    expect(f.actions).toHaveBeenCalledWith(1, { type: 'signIn', provider: 'claude' })

    f.update({
      signingIn: 'claude',
      signInUrl: 'https://claude.example.test/oauth',
      signInAcceptsCode: true
    })
    await whenSettled()
    expect(screen.getByText('Finish signing in in your browser')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Open page' }))
    expect(f.actions).toHaveBeenCalledWith(1, { type: 'openSignInPage' })
    fireEvent.input(screen.getByLabelText('Claude Code sign-in code'), {
      target: { value: 'abc#123' }
    })
    await whenSettled()
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(f.actions).toHaveBeenCalledWith(1, { type: 'signInCode', code: 'abc#123' })

    f.update({
      signingIn: null,
      signInUrl: null,
      signInAcceptsCode: false,
      signInError: 'OAuth error: Invalid code'
    })
    await whenSettled()
    expect(screen.getByRole('alert').textContent).toBe('OAuth error: Invalid code')
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
  })

  it('keeps model settings compact and announces actual reasoning effort rather than its index', async () => {
    const f = fixture('thread', () => <AgentModelSettings threadId="thread" />)
    await whenSettled()
    fireEvent.click(screen.getByRole('button', { name: 'Model settings' }))
    await whenSettled()
    const effort = screen.getByRole('slider', { name: 'Reasoning effort' })
    expect(effort.getAttribute('aria-valuetext')).toBe('Medium')
    expect(screen.getByText('Low')).toBeTruthy()
    expect(screen.getByText('Max')).toBeTruthy()
    expect(
      screen
        .getByRole('combobox', { name: 'Agent provider' })
        .closest('[data-size]')
        ?.getAttribute('data-size')
    ).toBe('xs')
    fireEvent.input(effort, { target: { value: '3' } })
    await whenSettled()
    expect(f.actions).toHaveBeenCalledWith(1, { type: 'effort', thread: 'thread', value: 'xhigh' })
    expect(effort.getAttribute('aria-valuetext')).toBe('Extra high')
    f.run()
    await whenSettled()
    expect((effort as HTMLInputElement).disabled).toBe(true)
  })

  it('leaves its shortcut to a chord waiting for the second stroke', async () => {
    const run = vi.fn()
    const chord = { key: 'k', primary: true, second: { key: 'i', primary: true } }
    const stop = createKeybindChords(() => [{ keybinds: [chord], customized: true, run }]).listen()
    try {
      const f = fixture('thread', () => <AgentSummon />)
      await whenSettled()
      fireEvent.keyDown(document.body, { key: 'k', ctrlKey: true })
      fireEvent.keyDown(document.body, { key: 'i', ctrlKey: true })
      await whenSettled()
      expect(run).toHaveBeenCalledOnce()
      expect(f.actions.mock.calls.some(([, action]) => action.type === 'captureSelection')).toBe(
        false
      )
      expect(screen.queryByRole('dialog', { name: 'Ask the agent' })).toBeNull()
    } finally {
      stop()
    }
  })

  it('retains the open floating composer and draft through ordinary streaming publications and closes on project ownership change', async () => {
    const f = fixture('thread', () => <AgentSummon />)
    await whenSettled()
    f.update({ summon: 1 })
    await whenSettled()
    const prompt = (await screen.findByRole('textbox', {
      name: 'Ask the agent'
    })) as HTMLTextAreaElement
    fireEvent.input(prompt, { target: { value: 'Keep my active draft' } })
    await whenSettled()
    const focusCaptures = f.actions.mock.calls.filter(
      ([, action]) => action.type === 'captureSelection'
    ).length
    f.run()
    f.update({
      threads: f.read().threads.map(thread => ({
        ...thread,
        messages: [
          {
            id: 'reply',
            role: 'assistant',
            parts: [{ type: 'text', text: 'A streamed update' }],
            elapsed: null
          }
        ]
      }))
    })
    await whenSettled()
    expect(screen.getByRole('textbox', { name: 'Ask the agent' })).toBe(prompt)
    expect(prompt.value).toBe('Keep my active draft')
    expect(
      f.actions.mock.calls.filter(([, action]) => action.type === 'captureSelection')
    ).toHaveLength(focusCaptures)
    f.update({ owner: 2 })
    await whenSettled()
    expect(screen.queryByRole('textbox', { name: 'Ask the agent' })).toBeNull()
  })

  it.each(['bar', 'pane'] as const)(
    'submits the live %s input before its native publication settles',
    async variant => {
      const f = fixture('thread', () => <AgentComposer threadId="thread" variant={variant} />)
      await whenSettled()
      const prompt = screen.getByRole('textbox', {
        name: variant === 'bar' ? 'Ask the agent' : 'Agent prompt'
      })
      fireEvent.input(prompt, { target: { value: 'Use this newly typed request' } })
      fireEvent.keyDown(prompt, { key: 'Enter' })
      expect(f.actions).toHaveBeenLastCalledWith(
        1,
        variant === 'bar'
          ? { type: 'summon', text: 'Use this newly typed request' }
          : { type: 'send', thread: 'thread', text: 'Use this newly typed request' }
      )
    }
  )

  // jsdom's synthetic typing doesn't open ui-sdk's suggestions; `TextTriggerMenu` and
  // `createMentionFiles` cover choosing a file and retrying a failed listing.
  it('connects the prompt to file suggestions and leaves Shift+Enter to text editing', async () => {
    const f = fixture('thread', () => <AgentComposer threadId="thread" variant="pane" />)
    await whenSettled()
    const prompt = screen.getByRole('textbox', { name: 'Agent prompt' }) as HTMLTextAreaElement
    expect(prompt.getAttribute('aria-haspopup')).toBe('listbox')
    expect(fireEvent.keyDown(prompt, { key: 'Enter', shiftKey: true })).toBe(true)
    expect(f.actions.mock.calls.some(([, action]) => action.type === 'send')).toBe(false)
  })

  it('preserves a pending answer while unrelated snapshots publish', async () => {
    const f = fixture('thread', () => <AgentRequests threadId="thread" />)
    f.run({
      question: {
        type: 'input',
        requestId: 'question',
        questions: [{ id: 'color', question: 'What color?', options: [], secret: false }]
      }
    })
    await whenSettled()
    const answer = screen.getByRole('textbox', { name: 'What color?' }) as HTMLInputElement
    fireEvent.input(answer, { target: { value: 'Blue' } })
    await whenSettled()
    f.update({ webSearch: true })
    await whenSettled()
    expect(answer.value).toBe('Blue')
    fireEvent.submit(screen.getByRole('form', { name: 'Agent question' }))
    expect(f.actions).toHaveBeenLastCalledWith(1, {
      type: 'answer',
      thread: 'thread',
      request: 'question',
      answers: { color: 'Blue' }
    })
  })

  it('shows what a tool looked at as a small preview that expands on click', async () => {
    const image = { mimeType: 'image/png' as const, data: 'iVBORw0KGgo=' }
    render(() => (
      <AgentOutcome
        part={{
          type: 'action',
          title: 'Viewed pack_icon.png',
          icon: 'image',
          path: 'RP/pack_icon.png',
          images: [image],
          status: 'done',
          raw: []
        }}
        onOpen={() => {}}
      />
    ))
    await whenSettled()
    const row = screen.getByRole('button', { name: 'Viewed pack_icon.png' }) as HTMLButtonElement
    expect(row.disabled).toBe(true)
    expect(row.getAttribute('aria-expanded')).toBeNull()
    const preview = screen.getByRole('button', { name: 'Expand Viewed pack_icon.png' })
    expect(preview.querySelector('img')?.getAttribute('src')).toBe(
      'data:image/png;base64,iVBORw0KGgo='
    )
    expect(document.querySelector('[data-agent-image-expanded]')).toBeNull()
    fireEvent.click(preview)
    await whenSettled()
    expect(screen.getByRole('img', { name: 'Viewed pack_icon.png' })).toBeTruthy()
    expect(preview.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(
      screen.getAllByRole('button', { name: 'Collapse Viewed pack_icon.png' }).at(-1)!
    )
    await whenSettled()
    expect(document.querySelector('[data-agent-image-expanded]')).toBeNull()
  })

  it('keeps tool rows with empty raw non-expandable while still showing path meta', async () => {
    const open = vi.fn()
    render(() => (
      <AgentOutcome
        part={{
          type: 'change',
          action: 'edited',
          title: 'Edited firefly.json',
          path: 'BP/entities/firefly.json',
          images: [],
          status: 'done',
          raw: [],
          diagnostics: 'clean',
          detail: ''
        }}
        onOpen={open}
      />
    ))
    await whenSettled()
    const row = screen.getByRole('button', { name: 'firefly.json' }) as HTMLButtonElement
    expect(row.disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'BP/entities/firefly.json' }))
    expect(open).toHaveBeenCalledExactlyOnceWith('BP/entities/firefly.json')
  })

  it('keeps a typed answer when the question view closes and opens again', async () => {
    const [shown, setShown] = createSignal(true)
    const f = fixture('thread', () => (
      <Show when={shown()}>
        <AgentRequests threadId="thread" />
      </Show>
    ))
    f.run({
      question: {
        type: 'input',
        requestId: 'question',
        questions: [{ id: 'color', question: 'What color?', options: [], secret: false }]
      }
    })
    await whenSettled()
    fireEvent.input(screen.getByRole('textbox', { name: 'What color?' }), {
      target: { value: 'Blue' }
    })
    await whenSettled()
    expect(f.actions).toHaveBeenLastCalledWith(1, {
      type: 'questionDraft',
      thread: 'thread',
      request: 'question',
      answers: { color: 'Blue' }
    })
    setShown(false)
    await whenSettled()
    setShown(true)
    await whenSettled()
    expect((screen.getByRole('textbox', { name: 'What color?' }) as HTMLInputElement).value).toBe(
      'Blue'
    )
  })

  it('does not preselect a suggested answer and exposes an explicit skip action', async () => {
    const f = fixture('thread', () => <AgentRequests threadId="thread" />)
    f.run({
      question: {
        type: 'input',
        requestId: 'question',
        questions: [
          {
            id: 'color',
            question: 'What color?',
            options: [{ label: 'Blue', description: 'Cool color' }],
            secret: false
          }
        ]
      }
    })
    await whenSettled()
    expect((screen.getByRole('textbox', { name: 'What color?' }) as HTMLInputElement).value).toBe(
      ''
    )
    fireEvent.click(screen.getByRole('button', { name: 'Skip question' }))
    expect(f.actions).toHaveBeenLastCalledWith(1, {
      type: 'skipQuestion',
      thread: 'thread',
      request: 'question'
    })
  })

  it('cancels a summon that is still connecting from its pill', async () => {
    const f = fixture('thread', () => <AgentSummon />)
    const handle = f.actions.getMockImplementation()!
    f.actions.mockImplementation((owner, action) =>
      action.type === 'refresh' ? new Promise<void>(() => {}) : handle(owner, action)
    )
    f.update({ providers: [] })
    await whenSettled()
    f.update({ summon: 1 })
    await whenSettled()
    const pill = await screen.findByRole('button', { name: /Connecting to the agent/ })
    expect(pill.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(pill)
    await whenSettled()
    expect(screen.queryByRole('button', { name: /Connecting to the agent/ })).toBeNull()
    expect(screen.queryByRole('textbox', { name: 'Ask the agent' })).toBeNull()
  })

  it('updates the same floating pill from thinking to the current tool while later status rows arrive', async () => {
    const f = fixture('thread', () => <AgentSummon />)
    f.run()
    f.update({
      threads: [
        {
          ...f.read().threads[0]!,
          messages: [
            {
              id: 'reply',
              role: 'assistant',
              parts: [{ type: 'reasoning', text: 'Inspecting the project', active: true }],
              elapsed: null
            }
          ]
        }
      ]
    })
    await whenSettled()
    const pill = await screen.findByRole('button', { name: /Thinking/ })
    f.update({
      threads: [
        {
          ...f.read().threads[0]!,
          messages: [
            {
              id: 'reply',
              role: 'assistant',
              parts: [
                { type: 'reasoning', text: 'Inspecting the project', active: false },
                {
                  type: 'command',
                  commands: [{ command: 'Read cow.json', output: '', status: 'running' }],
                  failed: 0,
                  status: 'running',
                  raw: []
                },
                { type: 'status', text: 'Reading project content' }
              ],
              elapsed: null
            }
          ]
        }
      ]
    })
    await whenSettled()
    expect(await screen.findByRole('button', { name: /Running Read cow.json/ })).toBe(pill)
    f.run({ question: { type: 'input', requestId: 'question', questions: [] } })
    await whenSettled()
    expect(await screen.findByRole('button', { name: /Local thread needs you/ })).toBe(pill)
  })

  it('shows the waiting affordance and singular review count on the floating pill', async () => {
    const f = fixture('thread', () => <AgentSummon />)
    f.run({
      approvals: 1,
      approval: { type: 'permission', requestId: 'permission', tool: 'Bash', summary: 'echo local' }
    })
    await whenSettled()
    const waiting = await screen.findByRole('button', { name: /Local thread needs you/ })
    expect(waiting.querySelector('[data-icon="message-circle-question"]')).toBeTruthy()
    expect(waiting.querySelector('.animate-spin')).toBeNull()
    f.update({
      threads: [
        {
          ...f.thread,
          review: {
            id: 'review',
            title: 'Project',
            groups: [
              {
                id: 'group',
                title: 'One file',
                kind: 'edit',
                files: [
                  {
                    path: 'one.json',
                    action: 'edited',
                    concept: 'File',
                    added: 1,
                    removed: 0,
                    error: null,
                    text: null,
                    texture: null,
                    beforeSize: '2 B',
                    afterSize: '3 B'
                  }
                ]
              }
            ],
            verification: { label: 'Not checked', detail: '' },
            verificationRunning: false,
            issues: []
          }
        }
      ]
    })
    await whenSettled()
    expect(await screen.findByRole('button', { name: /1 change to review/ })).toBeTruthy()
  })

  it('offers Send now on the exact queued message, retains its card while steering, and hides unsupported steering', async () => {
    const f = fixture('thread', () => <AgentQueue threadId="thread" />)
    await whenSettled()
    const send = screen.getByRole('button', { name: 'Send now' })
    const remove = screen.getByRole('button', { name: 'Remove queued message' })
    expect(screen.getByText('Next: Then update the animation')).toBeTruthy()
    expect(screen.getByText('fox.json')).toBeTruthy()
    fireEvent.click(send)
    expect(f.actions).toHaveBeenCalledExactlyOnceWith(1, {
      type: 'sendQueuedNow',
      thread: 'thread',
      id: 'queued-intent'
    })
    f.update({ threads: [{ ...f.thread, steering: true }] })
    await whenSettled()
    expect(screen.getByRole('button', { name: 'Send now' })).toBe(send)
    expect((send as HTMLButtonElement).disabled).toBe(true)
    expect(remove.getAttribute('aria-disabled')).toBe('true')
    f.update({ threads: [{ ...f.thread, canSteer: false }] })
    await whenSettled()
    expect(screen.queryByRole('button', { name: 'Send now' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Remove queued message' })).toBe(remove)
    expect((remove as HTMLButtonElement).disabled).toBe(false)
  })

  it('answers the questions of all threads one after the other and lists what they do', async () => {
    const f = fixture('thread', () => <AgentSummonPanel {...panelProps} />)
    const question = (id: string) => ({
      type: 'input' as const,
      requestId: `q-${id}`,
      questions: [{ id: 'q', header: '', question: `Which ${id}?`, options: [], secret: false }]
    })
    const run = (patch: Partial<AgentRun>): AgentRun => ({
      startedAt: 1,
      approval: null,
      approvals: 0,
      question: null,
      questionAnswers: {},
      ...patch
    })
    const other = (id: string, patch: Partial<AgentThreadView>): AgentThreadView => ({
      ...f.thread,
      id,
      title: id,
      desk: false,
      queue: [],
      ...patch
    })
    f.update({
      threads: [
        { ...f.thread, queue: [] },
        other('Model', { run: run({ question: question('shape') }) }),
        other('Texture', { run: run({ question: question('color') }) }),
        other('Sounds', { rest: 'Starts 02:00', waiting: true }),
        other('Quiet', {})
      ]
    })
    await whenSettled()
    expect(screen.getByText('1 of 2')).toBeTruthy()
    expect(screen.getByText('Which shape?')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Next question' }))
    await whenSettled()
    expect(screen.getByText('2 of 2')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Skip question' }))
    expect(f.actions).toHaveBeenLastCalledWith(1, {
      type: 'skipQuestion',
      thread: 'Texture',
      request: 'q-color'
    })
    expect(screen.getByText('Starts 02:00')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Show Quiet' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Start Sounds now' }))
    expect(f.actions).toHaveBeenLastCalledWith(1, { type: 'wake', thread: 'Sounds' })
    fireEvent.click(screen.getByRole('button', { name: 'Show Sounds' }))
    expect(f.actions).toHaveBeenLastCalledWith(1, { type: 'panel', thread: 'Sounds' })
  })

  it('mixes takes kind by kind', async () => {
    const f = fixture('thread', () => <AgentTakes jobId="job" />)
    const file = (path: string, concept: string) => ({
      path,
      action: 'created' as const,
      concept,
      added: 1,
      removed: 0,
      error: null,
      text: null,
      texture: null,
      beforeSize: '',
      afterSize: ''
    })
    const take = (letter: string, picked: string[]): AgentThreadView => ({
      ...f.thread,
      id: letter,
      title: letter,
      desk: false,
      over: { id: 'job', title: 'Ghost' },
      take: { letter, picked, image: { mimeType: 'image/png', data: 'AAAA' } },
      review: {
        id: letter,
        title: 'Ghost',
        groups: [
          {
            id: 'ghost',
            title: 'Ghost',
            kind: 'Entity',
            files: [file('RP/ghost.geo.json', 'Model'), file('RP/ghost.png', 'Texture')]
          }
        ],
        verification: { label: '', detail: '' },
        verificationRunning: false,
        issues: []
      }
    })
    f.update({
      threads: [
        { ...f.thread, id: 'job', title: 'Ghost', desk: false, job: true },
        take('B', []),
        take('A', ['RP/ghost.geo.json'])
      ]
    })
    await whenSettled()
    expect(screen.getAllByRole('img').map(image => image.getAttribute('alt'))).toEqual([
      'Take A',
      'Take B'
    ])
    const pressed = (name: string) =>
      screen.getByRole('button', { name }).getAttribute('aria-pressed')
    expect(pressed('Use the model of take A')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: 'Use the texture of take B' }))
    expect(f.actions).toHaveBeenLastCalledWith(1, {
      type: 'useTake',
      thread: 'B',
      paths: ['RP/ghost.png']
    })
  })
})
