import { render, fireEvent } from '@solidjs/testing-library'
import { screen } from '@testing-library/dom'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { AgentComposerFrame, AgentContextChip } from './agent-composer'
import { AgentMessage, AgentPrompt, AgentTranscriptFrame, AgentTurn } from './agent-transcript'
import { AgentPanel } from './agent-panel'
import { AgentPill } from './agent-pill'
import { AgentToolRow } from './agent-tool'
import { AgentWelcome, AgentWorkspace, AgentThreadHeader } from './agent-thread'
import { Textarea } from './controls'

it('keeps a busy agent pill actionable and renders shared keyboard hints without native titles', () => {
  const activate = vi.fn()
  render(() => (
    <AgentPill label="Checking files" busy shortcuts={['mod', 'I']} onClick={activate} />
  ))
  const pill = screen.getByRole('button', { name: /Checking files/ })
  expect(pill.getAttribute('aria-busy')).toBe('true')
  // One key cap holds the whole combination.
  expect([...pill.querySelectorAll('kbd')].map(kbd => kbd.textContent)).toEqual(['Ctrl+I'])
  fireEvent.click(pill)
  expect(activate).toHaveBeenCalledOnce()
  expect(pill.querySelector('[title]')).toBeNull()
})

it('composes review and composer slots without remounting a focused draft when activity changes', () => {
  let status!: (value: string) => unknown
  render(() => {
    const [activity, setActivity] = createSignal('Checking files')
    const [draft, setDraft] = createSignal('')
    status = setActivity
    return (
      <AgentPanel
        ariaLabel="Ask in place"
        composer={
          <Textarea
            ariaLabel="Prompt"
            appearance="plain"
            value={draft()}
            onValueChange={setDraft}
          />
        }
        footer={<button>Open thread</button>}
      >
        <p role="status">{activity()}</p>
      </AgentPanel>
    )
  })
  flush()
  const input = screen.getByRole('textbox', { name: 'Prompt' }) as HTMLTextAreaElement
  input.focus()
  fireEvent.input(input, { target: { value: 'Keep this draft' } })
  flush()
  status('Reviewing changes')
  flush()
  expect(screen.getByRole('textbox', { name: 'Prompt' })).toBe(input)
  expect(input.value).toBe('Keep this draft')
  expect(document.activeElement).toBe(input)
  expect(screen.getByRole('dialog', { name: 'Ask in place' }).getAttribute('aria-modal')).toBe(
    'false'
  )
  expect(screen.getByRole('status').textContent).toBe('Reviewing changes')
  expect(screen.getByRole('button', { name: 'Open thread' })).toBeTruthy()
})

it('docks the thread composer outside the scrolling review context and retains its focus through context updates', () => {
  let update!: (value: string) => unknown
  const view = render(() => {
    const [review, setReview] = createSignal('One pending file')
    update = setReview
    return (
      <AgentWorkspace
        header={<h2>Agent thread</h2>}
        context={<section>{review()}</section>}
        composer={
          <AgentComposerFrame>
            <textarea aria-label="Docked prompt" />
          </AgentComposerFrame>
        }
      >
        <p>Transcript</p>
      </AgentWorkspace>
    )
  })
  flush()
  const input = view.getByRole('textbox', { name: 'Docked prompt' })
  input.focus()
  const context = view.container.querySelector('[data-agent-context]')!
  expect(context.contains(input)).toBe(false)
  expect(context.classList.contains('overflow-y-auto')).toBe(true)
  update('A long review with many pending files')
  flush()
  expect(view.getByRole('textbox', { name: 'Docked prompt' })).toBe(input)
  expect(document.activeElement).toBe(input)
})

it('renders harness transcript parts with expandable tool rows and removable context chips', () => {
  const remove = vi.fn()
  const starter = vi.fn()
  render(() => (
    <AgentTranscriptFrame>
      <AgentThreadHeader
        title="Firefly"
        status="Claude Code · Sonnet"
        state={{ label: 'Working', tone: 'accent', busy: true }}
        actions={<button type="button">New thread</button>}
      />
      <AgentMessage role="user">
        <AgentPrompt>Add a glowing firefly</AgentPrompt>
      </AgentMessage>
      <AgentMessage role="assistant">
        <AgentTurn actions={<button type="button">Copy</button>}>
          <AgentToolRow label="Explored 2 files" icon="telescope" tone="success" defaultOpen>
            <pre>BP/entities/firefly.json</pre>
          </AgentToolRow>
          <AgentToolRow label="firefly.json" icon="file-pen-line" expandable={false} />
          <p>Ready to review.</p>
        </AgentTurn>
      </AgentMessage>
      <AgentContextChip label="firefly.json" icon="file" onRemove={remove} />
      <AgentWelcome
        title="What are we building?"
        description="Describe a feature or a fix."
        starters={['Add a mob']}
        onStarter={starter}
      />
    </AgentTranscriptFrame>
  ))
  flush()
  expect(screen.getByRole('heading', { name: 'Firefly' })).toBeTruthy()
  expect(screen.getByText('Add a glowing firefly').getAttribute('data-agent-prompt')).toBe('')
  expect(
    screen.getByRole('button', { name: /Explored 2 files/ }).getAttribute('aria-expanded')
  ).toBe('true')
  expect(screen.getByText('BP/entities/firefly.json')).toBeTruthy()
  expect((screen.getByRole('button', { name: 'firefly.json' }) as HTMLButtonElement).disabled).toBe(
    true
  )
  fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
  expect(remove).toHaveBeenCalledOnce()
  fireEvent.click(screen.getByRole('button', { name: 'Add a mob' }))
  expect(starter).toHaveBeenCalledWith('Add a mob')
})

it('anchors an overflowing fitted panel to the newest reply item', async () => {
  // Stack every element by its `data-top`; the body overflows its 400px height.
  const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: Element
  ) {
    return { top: Number((this as HTMLElement).dataset.top ?? 0) } as DOMRect
  })
  const scrollHeight = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(2000)
  const clientHeight = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400)
  const view = render(() => (
    <AgentPanel fitLastTurn composer={<div>composer</div>}>
      <AgentMessage role="user" data-top="100">
        <AgentPrompt>Build a mob</AgentPrompt>
      </AgentMessage>
      <AgentMessage role="assistant">
        <AgentTurn>
          <p data-top="200">Plan</p>
          <p data-top="1200">Latest tool call</p>
        </AgentTurn>
      </AgentMessage>
    </AgentPanel>
  ))
  try {
    await Promise.resolve()
    await Promise.resolve()
    const body = view.container.querySelector('article')!.parentElement!.parentElement!
    // The latest tool call keeps the body's top inset above it, not the earlier prompt.
    expect(body.scrollTop).toBe(1200 - 16)
  } finally {
    view.unmount()
    rect.mockRestore()
    scrollHeight.mockRestore()
    clientHeight.mockRestore()
  }
})

it('sizes a fitted panel body, keeps history scrollable and exposes a resize grip', async () => {
  const view = render(() => (
    <AgentPanel fitLastTurn resizable composer={<div>composer</div>}>
      <AgentMessage role="user">
        <AgentPrompt>First</AgentPrompt>
      </AgentMessage>
      <AgentMessage role="assistant">
        <AgentTurn>Reply</AgentTurn>
      </AgentMessage>
    </AgentPanel>
  ))
  await Promise.resolve()
  flush()
  const grip = view.container.querySelector<HTMLElement>(
    '[role=separator][aria-label="Resize conversation"]'
  )!
  const body = view.container.querySelector('article')!.parentElement!.parentElement!
  expect(body.classList.contains('overflow-y-auto')).toBe(true)
  // The body gives way in a short frame, never the composer.
  expect(body.classList.contains('flex-initial')).toBe(true)
  expect(body.classList.contains('flex-none')).toBe(false)
  // jsdom lays nothing out, so the fitted body is empty and collapses to the composer.
  expect(body.style.height).toBe('0px')
  fireEvent.keyDown(grip, { key: 'ArrowUp' })
  flush()
  expect(body.style.height).toBe('96px')
  fireEvent.keyDown(grip, { key: 'ArrowUp' })
  flush()
  expect(body.style.height).toBe('106px')
  fireEvent.dblClick(grip)
  flush()
  expect(body.style.height).toBe('0px')
  view.unmount()
})
