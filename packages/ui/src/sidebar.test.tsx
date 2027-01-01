import { mockLocalStorage } from '../test/localStorage'
import { fireEvent, render } from '@solidjs/testing-library'
import { createEffect, createSignal, flush, OBSERVE, Show } from 'solid-js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import {
  SidebarFilterInput,
  SidebarInlineInput,
  SidebarSection,
  SidebarView,
  SidebarViewChip
} from './sidebar'
import { SectionActions } from './section'
import { TreeRow } from './tree'
import type { SidebarAction } from './sidebar-types'
import { SidebarSections } from './sidebar-sections'

describe('Sidebar inline naming', () => {
  it('selects only the file stem and preserves its input through validation updates', () => {
    let setInvalid!: (value: boolean) => unknown
    const committed = vi.fn()
    const result = render(() => {
      const [value, setValue] = createSignal('player.json')
      const [invalid, changeInvalid] = createSignal(false)
      setInvalid = changeInvalid
      return (
        <SidebarInlineInput
          value={value()}
          onValueChange={setValue}
          label="Rename"
          selectStem
          message={invalid() ? { text: 'That name already exists', severity: 'error' } : null}
          onCommit={committed}
          onCancel={vi.fn()}
        />
      )
    })
    flush()
    const input = result.getByRole('textbox', { name: 'Rename' }) as HTMLInputElement
    expect(document.activeElement).toBe(input)
    expect(input.selectionEnd).toBe(6)
    setInvalid(true)
    flush()
    expect(result.getByRole('textbox', { name: 'Rename' })).toBe(input)
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(result.getByRole('alert').textContent).toBe('That name already exists')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(committed).not.toHaveBeenCalled()
    setInvalid(false)
    flush()
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    expect(committed).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.blur(input)
    expect(committed).toHaveBeenCalledTimes(1)
  })

  it('cancels once on Escape and cancels an invalid blur rather than committing', () => {
    const canceled = vi.fn()
    const committed = vi.fn()
    const result = render(() => (
      <SidebarInlineInput
        value="new.json"
        label="New file name"
        onValueChange={vi.fn()}
        onCommit={committed}
        onCancel={canceled}
      />
    ))
    flush()
    const input = result.getByRole('textbox')
    fireEvent.keyDown(input, { key: 'Escape' })
    fireEvent.blur(input)
    expect(canceled).toHaveBeenCalledTimes(1)
    expect(committed).not.toHaveBeenCalled()
    result.unmount()
    const invalid = render(() => (
      <SidebarInlineInput
        value=""
        label="New folder name"
        onValueChange={vi.fn()}
        onCommit={committed}
        onCancel={canceled}
      />
    ))
    flush()
    fireEvent.blur(invalid.getByRole('textbox'))
    expect(canceled).toHaveBeenCalledTimes(2)
    expect(committed).not.toHaveBeenCalled()
  })

  it('returns focus to the row that held it when Enter ends the edit', async () => {
    const result = render(() => {
      const [editing, setEditing] = createSignal(true)
      return (
        <div role="tree" tabindex="-1">
          <div role="treeitem" tabindex="0" data-testid="row">
            <Show when={editing()}>
              <SidebarInlineInput
                value="player.json"
                label="Rename"
                onValueChange={vi.fn()}
                onCommit={() => setEditing(false)}
                onCancel={() => setEditing(false)}
              />
            </Show>
          </div>
        </div>
      )
    })
    flush()
    const input = result.getByRole('textbox', { name: 'Rename' })
    expect(document.activeElement).toBe(input)
    fireEvent.keyDown(input, { key: 'Enter', repeat: true })
    flush()
    expect(result.queryByRole('textbox', { name: 'Rename' })).toBe(input)
    fireEvent.keyDown(input, { key: 'Enter' })
    flush()
    await Promise.resolve()
    expect(document.activeElement).toBe(result.getByTestId('row'))
  })

  it('forgets the focus return when a click comes before a slow settle', async () => {
    let finish!: () => void
    const result = render(() => {
      const [editing, setEditing] = createSignal(true)
      finish = () => setEditing(false)
      return (
        <div role="treeitem" tabindex="0">
          <Show when={editing()}>
            <SidebarInlineInput
              value="player.json"
              label="Rename"
              onValueChange={vi.fn()}
              onCommit={vi.fn()}
              onCancel={vi.fn()}
            />
          </Show>
        </div>
      )
    })
    flush()
    const input = result.getByRole('textbox', { name: 'Rename' })
    fireEvent.keyDown(input, { key: 'Enter' })
    input.blur()
    fireEvent.pointerDown(document.body)
    finish()
    flush()
    await Promise.resolve()
    expect(document.activeElement).toBe(document.body)
  })

  it('leaves focus where a click moved it when blur ends the edit', async () => {
    const result = render(() => {
      const [editing, setEditing] = createSignal(true)
      return (
        <>
          <button>Elsewhere</button>
          <div role="treeitem" tabindex="0">
            <Show when={editing()}>
              <SidebarInlineInput
                value="player.json"
                label="Rename"
                onValueChange={vi.fn()}
                onCommit={() => setEditing(false)}
                onCancel={() => setEditing(false)}
              />
            </Show>
          </div>
        </>
      )
    })
    flush()
    const elsewhere = result.getByRole('button', { name: 'Elsewhere' })
    elsewhere.focus()
    flush()
    await Promise.resolve()
    expect(document.activeElement).toBe(elsewhere)
  })
})

describe('Sidebar section preferences', () => {
  beforeEach(mockLocalStorage)
  afterEach(() => vi.unstubAllGlobals())
  it('restores the user choice even when the initial section default is collapsed', () => {
    const first = render(() => (
      <SidebarSections storageKey="test-explorer">
        <SidebarSection id="open-editors" title="Open Editors" icon="layers" defaultOpen={false}>
          <span>Editor rows</span>
        </SidebarSection>
      </SidebarSections>
    ))
    flush()
    const toggle = first.getByRole('button', { name: 'Open Editors' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)
    flush()
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    first.unmount()
    const second = render(() => (
      <SidebarSections storageKey="test-explorer">
        <SidebarSection id="open-editors" title="Open Editors" icon="layers" defaultOpen={false}>
          <span>Editor rows</span>
        </SidebarSection>
      </SidebarSections>
    ))
    flush()
    expect(second.getByRole('button', { name: 'Open Editors' }).getAttribute('aria-expanded')).toBe(
      'true'
    )
  })
})

describe('Shared sidebar actions and filtering', () => {
  it('keeps action trigger identity while refreshed descriptors change busy state', () => {
    const run = vi.fn()
    let setActions!: (actions: SidebarAction[]) => unknown
    const result = render(() => {
      const [actions, changeActions] = createSignal<SidebarAction[]>([
        { id: 'refresh', label: 'Refresh', icon: 'refresh-cw', run }
      ])
      setActions = changeActions
      return <SectionActions actions={actions()} />
    })
    flush()
    const trigger = result.getByRole('button', { name: 'Refresh' }) as HTMLButtonElement
    trigger.focus()
    setActions([{ id: 'refresh', label: 'Refresh', icon: 'refresh-cw', loading: true, run }])
    flush()
    expect(result.getByRole('button', { name: 'Refresh' })).toBe(trigger)
    expect(trigger.getAttribute('aria-disabled')).toBe('true')
    trigger.click()
    expect(run).not.toHaveBeenCalled()
    setActions([{ id: 'refresh', label: 'Refresh', icon: 'refresh-cw', run }])
    flush()
    trigger.click()
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('leaves composing input alone and exposes consistent filter keyboard and disabled actions', () => {
    const changed = vi.fn()
    const submitted = vi.fn()
    const moved = vi.fn()
    const toggled = vi.fn()
    let disable!: (value: boolean) => unknown
    const result = render(() => {
      const [disabled, setDisabled] = createSignal(false)
      const [active, setActive] = createSignal(true)
      disable = setDisabled
      return (
        <SidebarFilterInput
          value="file"
          label="Filter files"
          onValueChange={changed}
          disabled={disabled()}
          onSubmit={submitted}
          onArrowDown={moved}
          toggles={[
            {
              id: 'case',
              label: 'Match case',
              icon: 'type',
              active: active(),
              toggle: () => {
                toggled()
                setActive(value => !value)
              }
            }
          ]}
        />
      )
    })
    flush()
    const input = result.getByRole('textbox', { name: 'Filter files' })
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true })
    expect(submitted).not.toHaveBeenCalled()
    expect(changed).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(moved).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(changed).toHaveBeenCalledWith('')
    const toggle = result.getByRole('button', { name: 'Match case' }) as HTMLButtonElement
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    toggle.click()
    flush()
    expect(toggled).toHaveBeenCalledTimes(1)
    expect(result.getByRole('button', { name: 'Match case' })).toBe(toggle)
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    disable(true)
    flush()
    expect(toggle.getAttribute('aria-disabled')).toBe('true')
    toggle.click()
    expect(toggled).toHaveBeenCalledTimes(1)
  })
})

it('settles an inline blur triggered by a focus effect without reading reactive values in the effect callback', () => {
  const capture = OBSERVE!.diagnostics.capture()
  try {
    const commit = vi.fn()
    let move!: () => void
    let target!: HTMLButtonElement
    const view = render(() => {
      const [moved, setMoved] = createSignal(false)
      move = () => setMoved(true)
      createEffect(moved, value => {
        if (value) target.focus()
      })
      return (
        <>
          <SidebarInlineInput
            value="new.json"
            label="New file name"
            message={null}
            onValueChange={vi.fn()}
            onCommit={commit}
            onCancel={vi.fn()}
          />
          <button
            ref={element => {
              target = element
            }}
          >
            Editor
          </button>
        </>
      )
    })
    flush()
    expect(document.activeElement).toBe(view.getByRole('textbox'))
    move()
    flush()
    expect(commit).toHaveBeenCalledTimes(1)
    expect(
      capture.events.filter(
        event =>
          event.code === 'STRICT_READ_UNTRACKED' || event.code === 'PRIMITIVE_IN_EFFECT_CALLBACK'
      )
    ).toEqual([])
  } finally {
    capture.stop()
  }
})

it('constructs shared row and panel JSX slots once while respecting conditional header actions', () => {
  const mounted = vi.fn()
  function Slot(props: { name: string }) {
    mounted(props.name)
    return <span>{props.name}</span>
  }
  const view = render(() => (
    <SidebarView
      title="Search"
      icon="search"
      toolbar={<Slot name="Toolbar" />}
      footer={<Slot name="Footer" />}
    >
      <TreeRow
        label="Match"
        actions={<Slot name="Row actions" />}
        decorations={<Slot name="Decorations" />}
      >
        <Slot name="Row content" />
      </TreeRow>
      <SidebarSection
        id="closed"
        title="Closed section"
        defaultOpen={false}
        headerActions={<Slot name="Header actions" />}
      >
        <span>Section body</span>
      </SidebarSection>
    </SidebarView>
  ))
  flush()
  for (const name of ['Toolbar', 'Footer', 'Row actions', 'Decorations', 'Row content'])
    expect(mounted.mock.calls.filter(call => call[0] === name).length).toBe(1)
  expect(mounted.mock.calls.filter(call => call[0] === 'Header actions').length).toBe(0)
  fireEvent.click(view.getByRole('button', { name: 'Closed section' }))
  flush()
  expect(mounted.mock.calls.filter(call => call[0] === 'Header actions').length).toBe(1)
})

it('renders live context beside the title while static copy stays available to assistive tech', () => {
  const view = render(() => (
    <SidebarView
      title="Design Review"
      icon="files"
      eyebrow="Project"
      description="Browse files"
      leading={<span data-testid="monogram">DR</span>}
      meta={<SidebarViewChip label="BP" color="red" />}
    >
      <span>Body</span>
    </SidebarView>
  ))
  const header = view.getByRole('heading', { name: 'Design Review' }).closest('header')!
  expect(header.contains(view.getByTestId('monogram'))).toBe(true)
  expect(header.querySelector('[data-icon="files"]')).toBeNull()
  expect(header.textContent).toContain('BP')
  expect(view.getByText('Browse files').className).toContain('sr-only')
})
