import { fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { GuidedTour, TourStepIndicator, useTourTarget, type GuidedTourStep } from './guided-tour'

function withBox(element: HTMLElement, rect = { x: 40, y: 20, width: 100, height: 24 }) {
  element.getClientRects = () => [rect] as unknown as DOMRectList
  element.getBoundingClientRect = () =>
    ({
      ...rect,
      top: rect.y,
      left: rect.x,
      right: rect.x + rect.width,
      bottom: rect.y + rect.height
    }) as DOMRect
  return element
}

afterEach(() => {
  document.body.querySelectorAll('[data-test-target]').forEach(node => node.remove())
})

function mountTour(steps: GuidedTourStep[], onClose = vi.fn()) {
  const changes = vi.fn()
  const view = render(() => {
    const [step, setStep] = createSignal(0)
    const [open, setOpen] = createSignal(true)
    return (
      <GuidedTour
        open={open()}
        label="Your first mob"
        steps={steps}
        step={step()}
        onStepChange={next => {
          changes(next)
          setStep(next)
        }}
        onClose={reason => {
          onClose(reason)
          setOpen(false)
        }}
      />
    )
  })
  flush()
  return { view, changes, onClose }
}

describe('GuidedTour', () => {
  it('walks forward and back through its steps and completes on the last one', async () => {
    const { changes, onClose } = mountTour([
      { id: 'one', title: 'Welcome', content: <p>Make a mob.</p> },
      { id: 'two', title: 'Build', content: <p>Press Build.</p> },
      { id: 'three', title: 'Play', content: <p>Launch the game.</p> }
    ])
    await screen.findByRole('dialog', { name: 'Welcome' })
    screen.getByText('Step 1 of 3')
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    flush()
    await screen.findByText('Press Build.')
    screen.getByText('Step 2 of 3')
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    flush()
    await screen.findByText('Make a mob.')
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    flush()
    fireEvent.click(await screen.findByRole('button', { name: 'Next' }))
    flush()
    expect(screen.queryByRole('button', { name: 'Skip tour' })).toBeNull()
    fireEvent.click(await screen.findByRole('button', { name: 'Done' }))
    flush()
    expect(changes.mock.calls.map(call => call[0])).toEqual([1, 0, 1, 2])
    expect(onClose).toHaveBeenCalledExactlyOnceWith('complete')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('dismisses with Skip tour and with Escape, but not with an outside click', async () => {
    const skipped = mountTour([
      { id: 'one', title: 'Welcome', content: <p>Hello</p> },
      { id: 'two', title: 'Next up', content: <p>More</p> }
    ])
    fireEvent.click(await screen.findByRole('button', { name: 'Skip tour' }))
    flush()
    expect(skipped.onClose).toHaveBeenCalledExactlyOnceWith('dismiss')
    skipped.view.unmount()

    const escaped = mountTour([{ id: 'one', title: 'Welcome', content: <p>Hello</p> }])
    const dialog = await screen.findByRole('dialog', { name: 'Welcome' })
    fireEvent.pointerDown(document.body)
    fireEvent.mouseDown(document.body)
    flush()
    expect(escaped.onClose).not.toHaveBeenCalled()
    fireEvent.keyDown(dialog, { key: 'Escape' })
    flush()
    expect(escaped.onClose).toHaveBeenCalledExactlyOnceWith('dismiss')
  })

  it('runs step actions and advances after one that leads on', async () => {
    const open = vi.fn()
    const copy = vi.fn()
    const { changes } = mountTour([
      {
        id: 'create',
        title: 'Create a mob',
        content: <p>Open Create Feature.</p>,
        actions: [
          { id: 'copy', label: 'Copy identifier', onSelect: copy },
          {
            id: 'open',
            label: 'Open Create Feature',
            variant: 'primary',
            then: 'next',
            onSelect: open
          }
        ]
      },
      { id: 'name', title: 'Name it', content: <p>Give it a name.</p> }
    ])
    fireEvent.click(await screen.findByRole('button', { name: 'Copy identifier' }))
    flush()
    expect(copy).toHaveBeenCalledOnce()
    expect(changes).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Open Create Feature' }))
    flush()
    expect(open).toHaveBeenCalledOnce()
    expect(changes).toHaveBeenCalledExactlyOnceWith(1)
    await screen.findByText('Give it a name.')
  })

  it('highlights a target that mounts after the step opens and drops it when it goes away', async () => {
    mountTour([
      { id: 'build', title: 'Build', content: <p>Press Build.</p>, target: '[data-test-target]' }
    ])
    await screen.findByRole('dialog', { name: 'Build' })
    expect(document.querySelector('[data-slot="tour-spotlight"]')).toBeNull()
    const target = withBox(document.createElement('button'))
    target.dataset.testTarget = ''
    document.body.append(target)
    await waitFor(() =>
      expect(document.querySelector<HTMLElement>('[data-slot="tour-spotlight"]')?.style.top).toBe(
        '16px'
      )
    )
    const ring = document.querySelector<HTMLElement>('[data-slot="tour-spotlight"]')!
    expect(ring.getAttribute('aria-hidden')).toBe('true')
    expect(ring.style.width).toBe('108px')
    target.remove()
    await waitFor(() => expect(document.querySelector('[data-slot="tour-spotlight"]')).toBeNull())
  })
})

it('points at the first visible match of a selector', async () => {
  const hidden = document.createElement('button')
  const target = withBox(document.createElement('button'))
  for (const element of [hidden, target]) {
    element.dataset.testTarget = ''
    document.body.append(element)
  }
  mountTour([{ id: 'one', title: 'Here', content: <p>Look</p>, target: '[data-test-target]' }])
  await waitFor(() => expect(document.querySelector('[data-slot="tour-spotlight"]')).not.toBeNull())
})

it('moves the spotlight when its target moves without resizing', async () => {
  const target = withBox(document.createElement('button'))
  target.dataset.testTarget = ''
  document.body.append(target)
  mountTour([{ id: 'one', title: 'Here', content: <p>Look</p>, target: '[data-test-target]' }])
  await waitFor(() =>
    expect(document.querySelector<HTMLElement>('[data-slot="tour-spotlight"]')?.style.top).toBe(
      '16px'
    )
  )
  withBox(target, { x: 40, y: 220, width: 100, height: 24 })
  document.body.append(document.createElement('aside'))
  await waitFor(() =>
    expect(document.querySelector<HTMLElement>('[data-slot="tour-spotlight"]')?.style.top).toBe(
      '216px'
    )
  )
})

describe('useTourTarget', () => {
  it('ignores targets without a box, such as ones in a hidden tab', async () => {
    const hidden = document.createElement('div')
    hidden.dataset.testTarget = ''
    hidden.getClientRects = () => [] as unknown as DOMRectList
    document.body.append(hidden)
    let element!: () => HTMLElement | null
    render(() => {
      element = useTourTarget(() => '[data-test-target]')
      return null
    })
    flush()
    expect(element()).toBeNull()
    withBox(hidden)
    hidden.setAttribute('hidden', '')
    hidden.removeAttribute('hidden')
    await waitFor(() => expect(element()).toBe(hidden))
  })
})

it('reads out only the step count, not each dot', () => {
  const view = render(() => <TourStepIndicator step={1} total={4} />)
  const dots = view.container.querySelectorAll('[aria-hidden="true"] > span')
  expect(dots).toHaveLength(4)
  expect(dots[1]!.hasAttribute('data-current')).toBe(true)
  expect(dots[0]!.hasAttribute('data-done')).toBe(true)
  expect(view.container.textContent).toContain('Step 2 of 4')
})

it('completes the tour after an action that finishes it', async () => {
  const create = vi.fn()
  const { onClose } = mountTour([
    {
      id: 'start',
      title: 'Start with Salp',
      content: <p>Pick one.</p>,
      actions: [{ id: 'create', label: 'Create a project', then: 'finish', onSelect: create }]
    },
    { id: 'more', title: 'More', content: <p>More</p> }
  ])
  fireEvent.click(await screen.findByRole('button', { name: 'Create a project' }))
  flush()
  expect(create).toHaveBeenCalledOnce()
  expect(onClose).toHaveBeenCalledExactlyOnceWith('complete')
})
