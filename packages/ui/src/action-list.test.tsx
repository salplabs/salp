import { fireEvent, render } from '@solidjs/testing-library'
import { screen } from '@testing-library/dom'
import { createSignal, flush, OBSERVE } from 'solid-js'
import { describe, expect, it, vi } from 'vite-plus/test'
import { ActionList, type MenuItem } from './index'

describe('inline action menus', () => {
  it('skips disabled/loading rows and drills into nested commands with keyboard focus returning to the parent', async () => {
    const run = vi.fn()
    render(() => (
      <ActionList
        ariaLabel="File actions"
        groups={[
          [
            { id: 'unavailable', label: 'Unavailable', disabled: true },
            {
              id: 'files',
              label: 'Files',
              children: [[{ id: 'save', label: 'Save', shortcuts: ['mod', 'S'] }]]
            },
            { id: 'busy', label: 'Publishing', loading: true }
          ]
        ]}
        onSelect={run}
      />
    ))
    const parent = screen.getByRole('menuitem', { name: 'Files' })
    parent.focus()
    fireEvent.keyDown(parent, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(parent)
    fireEvent.keyDown(parent, { key: 'ArrowRight' })
    await Promise.resolve()
    flush()
    const save = screen.getByRole('menuitem', { name: 'Save' })
    expect(document.activeElement).toBe(save)
    fireEvent.click(save)
    expect(run).toHaveBeenCalledExactlyOnceWith('save')
    fireEvent.keyDown(save, { key: 'ArrowLeft' })
    await Promise.resolve()
    flush()
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Files' }))
  })

  it('focuses Back when all submenu actions are unavailable', async () => {
    render(() => (
      <ActionList
        ariaLabel="File actions"
        groups={[
          [
            {
              id: 'files',
              label: 'Files',
              children: [
                [
                  { id: 'save', label: 'Save', disabled: true },
                  { id: 'open', label: 'Open', loading: true }
                ]
              ]
            }
          ]
        ]}
      />
    ))
    const parent = screen.getByRole('menuitem', { name: 'Files' })
    parent.focus()
    fireEvent.keyDown(parent, { key: 'ArrowRight' })
    await Promise.resolve()
    flush()
    const back = screen.getByRole('menuitem', { name: 'Files' })
    expect(document.activeElement).toBe(back)
    fireEvent.keyDown(back, { key: 'Escape' })
    await Promise.resolve()
    flush()
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Files' }))
    expect(screen.queryByRole('menuitem', { name: 'Save' })).toBeNull()
  })

  it('retains native rows and focus when descriptors refresh, invokes current callbacks and guards unavailable ancestors', () => {
    const first = vi.fn(),
      current = vi.fn(),
      checked = vi.fn()
    let publish!: (items: MenuItem[][]) => void
    render(() => {
      const [groups, setGroups] = createSignal<MenuItem[][]>([
        [
          { id: 'save', label: 'Save', onSelect: first },
          { id: 'check', label: 'Auto save', checked: false, onCheckedChange: checked }
        ]
      ])
      publish = setGroups
      return <ActionList ariaLabel="Actions" groups={groups()} />
    })
    const row = screen.getByRole('menuitem', { name: 'Save' })
    row.focus()
    publish([
      [
        { id: 'save', label: 'Save', onSelect: current },
        { id: 'check', label: 'Auto save', checked: false, onCheckedChange: checked }
      ]
    ])
    flush()
    expect(screen.getByRole('menuitem', { name: 'Save' })).toBe(row)
    expect(document.activeElement).toBe(row)
    fireEvent.click(row)
    expect(first).not.toHaveBeenCalled()
    expect(current).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Auto save' }))
    expect(checked).toHaveBeenCalledExactlyOnceWith(true)
    publish([[{ id: 'save', label: 'Save', disabled: true, onSelect: first }]])
    flush()
    fireEvent.click(row)
    expect(first).not.toHaveBeenCalled()
  })

  it('highlights enabled pointer rows without activating commands or taking input focus', () => {
    const capture = OBSERVE!.diagnostics.capture()
    const run = vi.fn(),
      checked = vi.fn()
    try {
      const view = render(() => (
        <>
          <input aria-label="Find a file" />
          <ActionList
            ariaLabel="Actions"
            groups={[
              [
                { id: 'save', label: 'Save' },
                { id: 'check', label: 'Auto save', checked: true, onCheckedChange: checked },
                { id: 'disabled', label: 'Unavailable', disabled: true },
                { id: 'busy', label: 'Publishing', loading: true }
              ]
            ]}
            onSelect={run}
          />
        </>
      ))
      const input = view.getByRole('textbox', { name: 'Find a file' })
      const save = view.getByRole('menuitem', { name: 'Save' })
      const checkbox = view.getByRole('menuitemcheckbox', { name: 'Auto save' })
      input.focus()
      fireEvent.pointerEnter(save, { pointerType: 'mouse' })
      flush()
      expect(save.hasAttribute('data-highlighted')).toBe(true)
      expect(document.activeElement).toBe(input)
      fireEvent.pointerEnter(checkbox, { pointerType: 'mouse' })
      flush()
      expect(save.hasAttribute('data-highlighted')).toBe(false)
      expect(checkbox.hasAttribute('data-highlighted')).toBe(true)
      expect(checkbox.getAttribute('aria-checked')).toBe('true')
      for (const name of ['Unavailable', 'Publishing']) {
        const row = view.getByRole('menuitem', { name })
        fireEvent.pointerEnter(row, { pointerType: 'mouse' })
        flush()
        expect(row.hasAttribute('data-highlighted')).toBe(false)
        expect(view.container.querySelectorAll('[data-highlighted]')).toHaveLength(0)
      }
      fireEvent.pointerEnter(save, { pointerType: 'mouse' })
      fireEvent.pointerLeave(view.getByRole('menu', { name: 'Actions' }), { pointerType: 'mouse' })
      flush()
      expect(view.container.querySelectorAll('[data-highlighted]')).toHaveLength(0)
      expect(document.activeElement).toBe(input)
      expect(run).not.toHaveBeenCalled()
      expect(checked).not.toHaveBeenCalled()
      expect(
        capture.events.filter(event =>
          /STRICT_READ_UNTRACKED|REACTIVE_WRITE_IN_OWNED_SCOPE|PRIMITIVE_IN_EFFECT_CALLBACK/.test(
            event.code
          )
        )
      ).toEqual([])
    } finally {
      capture.stop()
    }
  })

  it('gives hover precedence, returns to keyboard focus, and clears focus highlight outside the list', () => {
    const view = render(() => {
      const [checked, setChecked] = createSignal(false)
      return (
        <>
          <input aria-label="Find a file" />
          <ActionList
            ariaLabel="Actions"
            groups={[
              [
                { id: 'save', label: 'Save' },
                { id: 'disabled', label: 'Unavailable', disabled: true },
                { id: 'check', label: 'Auto save', checked: checked(), onCheckedChange: setChecked }
              ]
            ]}
          />
        </>
      )
    })
    const input = view.getByRole('textbox', { name: 'Find a file' })
    const save = view.getByRole('menuitem', { name: 'Save' })
    const checkbox = view.getByRole('menuitemcheckbox', { name: 'Auto save' })
    save.focus()
    flush()
    expect(save.hasAttribute('data-highlighted')).toBe(true)
    fireEvent.pointerEnter(checkbox, { pointerType: 'mouse' })
    flush()
    expect(checkbox.hasAttribute('data-highlighted')).toBe(true)
    expect(save.hasAttribute('data-highlighted')).toBe(false)
    expect(document.activeElement).toBe(save)
    fireEvent.keyDown(save, { key: 'ArrowDown' })
    flush()
    expect(document.activeElement).toBe(checkbox)
    expect(checkbox.hasAttribute('data-highlighted')).toBe(true)
    fireEvent.pointerLeave(checkbox, { pointerType: 'mouse' })
    flush()
    expect(checkbox.hasAttribute('data-highlighted')).toBe(true)
    fireEvent.click(checkbox)
    flush()
    expect(checkbox.getAttribute('aria-checked')).toBe('true')
    fireEvent.keyDown(checkbox, { key: 'ArrowUp' })
    flush()
    expect(document.activeElement).toBe(save)
    expect(save.hasAttribute('data-highlighted')).toBe(true)
    expect(checkbox.hasAttribute('data-highlighted')).toBe(false)
    input.focus()
    flush()
    expect(view.container.querySelectorAll('[data-highlighted]')).toHaveLength(0)
  })

  it('uses the same hover and keyboard highlight for nested Back navigation', async () => {
    const view = render(() => (
      <>
        <input aria-label="Find a file" />
        <ActionList
          ariaLabel="Actions"
          groups={[[{ id: 'files', label: 'Files', children: [[{ id: 'save', label: 'Save' }]] }]]}
        />
      </>
    ))
    fireEvent.click(view.getByRole('menuitem', { name: 'Files' }))
    await Promise.resolve()
    flush()
    const save = view.getByRole('menuitem', { name: 'Save' })
    const back = view.getByRole('menuitem', { name: 'Files' })
    const input = view.getByRole('textbox', { name: 'Find a file' })
    input.focus()
    fireEvent.pointerEnter(back, { pointerType: 'mouse' })
    flush()
    expect(back.hasAttribute('data-highlighted')).toBe(true)
    expect(save.hasAttribute('data-highlighted')).toBe(false)
    expect(document.activeElement).toBe(input)
    back.focus()
    fireEvent.keyDown(back, { key: 'ArrowDown' })
    flush()
    expect(document.activeElement).toBe(save)
    expect(save.hasAttribute('data-highlighted')).toBe(true)
    fireEvent.keyDown(save, { key: 'ArrowUp' })
    flush()
    expect(document.activeElement).toBe(back)
    fireEvent.click(back)
    await Promise.resolve()
    flush()
    expect(document.activeElement).toBe(view.getByRole('menuitem', { name: 'Files' }))
  })
})
