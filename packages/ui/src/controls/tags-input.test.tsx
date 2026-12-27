import { screen } from '@testing-library/dom'
import { fireEvent, render } from '@solidjs/testing-library'
import { createSignal, flush, OBSERVE } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { TagsInput } from './tags-input'

it('resolves prepended content once and pastes separate tags while retaining invalid or over-limit drafts', () => {
  const capture = OBSERVE!.diagnostics.capture()
  const mounted = vi.fn()
  const changes = vi.fn()
  function Leading() {
    mounted()
    return <span>Include</span>
  }
  const view = render(() => {
    const [tags, setTags] = createSignal(['one'])
    const [query, setQuery] = createSignal('')
    return (
      <TagsInput
        ariaLabel="Pattern list"
        leading={<Leading />}
        description={false}
        value={tags()}
        query={query()}
        onValueChange={value => {
          changes(value)
          setTags(value)
        }}
        onQueryChange={setQuery}
        maxTags={3}
        validateTag={tag => tag !== 'invalid'}
      />
    )
  })
  flush()
  const input = view.getByRole('textbox', { name: 'Pattern list' }) as HTMLInputElement
  expect(
    view.getByText('Include').closest('.salp-field-leading')?.getAttribute('aria-hidden')
  ).toBe('true')
  expect(input.hasAttribute('aria-describedby')).toBe(false)
  fireEvent.paste(input, { clipboardData: { getData: () => ' two, one, invalid, three, four ' } })
  flush()
  expect(changes).toHaveBeenCalledExactlyOnceWith(['one', 'two', 'three'])
  expect(input.value).toBe('invalid, four')
  expect(view.getByRole('button', { name: 'Remove two' })).toBeDefined()
  expect(view.getByRole('button', { name: 'Remove three' })).toBeDefined()
  expect(mounted).toHaveBeenCalledOnce()
  view.unmount()
  expect(
    capture.events.filter(event =>
      ['STRICT_READ_UNTRACKED', 'NO_OWNER_EFFECT', 'REACTIVE_WRITE_IN_OWNED_SCOPE'].includes(
        event.code
      )
    )
  ).toEqual([])
  capture.stop()
})

it('names truncated chip text by its tooltip without a browser title', () => {
  vi.useFakeTimers()
  try {
    const tag = 'resources/very/long/path/**/*.json'
    const view = render(() => (
      <TagsInput
        ariaLabel="Included paths"
        value={[tag]}
        query=""
        onValueChange={() => {}}
        onQueryChange={() => {}}
      />
    ))
    flush()
    const label = view.getByRole('img', { name: tag })
    expect(label.hasAttribute('title')).toBe(false)
    fireEvent.pointerEnter(label, { pointerType: 'mouse' })
    vi.advanceTimersByTime(401)
    flush()
    const tooltip = screen.getByRole('tooltip')
    expect(tooltip.textContent).toBe(tag)
    expect(label.getAttribute('aria-labelledby')).toBe(tooltip.id)
    expect(view.getByRole('button', { name: `Remove ${tag}` }).getAttribute('title')).toBeNull()
    view.unmount()
  } finally {
    vi.useRealTimers()
  }
})
