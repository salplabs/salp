import { render } from '@solidjs/web'
import { fireEvent } from '@solidjs/testing-library'
import { screen, waitFor, within } from '@testing-library/dom'
import { flush, OBSERVE } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { EditorChromeExample } from './EditorChromeExample'

it('demonstrates expanded and collapsed groups using the same public file tab chrome', () => {
  const capture = OBSERVE!.diagnostics.capture()
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(() => <EditorChromeExample />, root)
  try {
    flush()
    const resources = screen.getByRole('region', { name: 'Resources editor example' })
    const behaviors = screen.getByRole('region', { name: 'Behaviors editor example' })
    expect(resources.querySelectorAll('.salp-file-tab')).toHaveLength(3)
    expect(behaviors.querySelectorAll('.salp-file-tab')).toHaveLength(1)
    expect(within(behaviors).queryByRole('button', { name: /Collapse group/ })).toBeNull()
    expect(within(behaviors).getByRole('tab').textContent).toContain('Behaviors2')
    expect(behaviors.querySelectorAll('[data-file-tab-icon]')).toHaveLength(2)
    const actions = within(resources).getByRole('button', { name: 'Actions for Resources' })
    expect(actions.closest('[data-tab-group-header]')).toBeNull()
    expect(root.querySelector('button button')).toBeNull()
    fireEvent.click(
      within(resources).getByRole('button', { name: 'Collapse group Resources, 3 open files' })
    )
    flush()
    expect(resources.querySelectorAll('.salp-file-tab')).toHaveLength(1)
    expect(
      within(resources).getByRole('button', { name: 'Expand tab group Resources' })
    ).not.toBeNull()
    fireEvent.click(within(behaviors).getByRole('button', { name: 'Expand tab group Behaviors' }))
    flush()
    expect(behaviors.querySelectorAll('.salp-file-tab')).toHaveLength(2)
    expect(
      within(behaviors).getByRole('button', { name: 'Collapse group Behaviors, 2 open files' })
    ).not.toBeNull()
    fireEvent.click(within(resources).getByRole('button', { name: 'Close Resources' }))
    flush()
    expect(resources.querySelectorAll('.salp-file-tab')).toHaveLength(0)
    expect(behaviors.querySelectorAll('.salp-file-tab')).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: 'Reset example' }))
    flush()
    expect(resources.querySelectorAll('.salp-file-tab')).toHaveLength(3)
    expect(behaviors.querySelectorAll('.salp-file-tab')).toHaveLength(1)
    expect(
      capture.events.filter(event =>
        /STRICT_READ_UNTRACKED|PRIMITIVE_IN_EFFECT_CALLBACK|NO_OWNER/.test(event.code)
      )
    ).toEqual([])
  } finally {
    capture.stop()
    dispose()
    root.remove()
  }
})

it('runs group menu actions without changing the independent editor pane', async () => {
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(() => <EditorChromeExample />, root)
  try {
    flush()
    const resources = screen.getByRole('region', { name: 'Resources editor example' })
    const behaviors = screen.getByRole('region', { name: 'Behaviors editor example' })
    const trigger = within(resources).getByRole('button', { name: 'Actions for Resources' })
    fireEvent.pointerDown(trigger, { pointerType: 'mouse', button: 0 })
    fireEvent.click(trigger)
    flush()
    const save = await screen.findByRole('menuitem', { name: 'Save all files' })
    fireEvent.pointerUp(save, { pointerType: 'mouse', button: 0 })
    // ui-sdk runs an item on the click that completes the press.
    fireEvent.click(save)
    flush()
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    await waitFor(() =>
      expect(
        within(resources).queryByRole('img', { name: 'manifest.json has unsaved changes' })
      ).toBeNull()
    )
    expect(
      within(behaviors).getByRole('img', { name: 'Behaviors has unsaved changes' })
    ).not.toBeNull()
    const selected = within(resources)
      .getAllByRole('tab')
      .find(tab => tab.getAttribute('aria-selected') === 'true')
    expect(selected?.textContent).toContain('manifest.json')
  } finally {
    dispose()
    root.remove()
  }
})

it('keeps expanded and collapsed tab paths in accessible metadata instead of hover hints', () => {
  vi.useFakeTimers()
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(() => <EditorChromeExample />, root)
  try {
    flush()
    const resources = screen.getByRole('region', { name: 'Resources editor example' })
    const behaviors = screen.getByRole('region', { name: 'Behaviors editor example' })
    const tabs = [
      within(resources).getByRole('tab', { name: /manifest.json/ }),
      within(behaviors).getByRole('tab')
    ]
    for (const [index, tab] of tabs.entries()) {
      expect(tab.getAttribute('aria-description')).toBe(index ? 'entity.json' : 'manifest.json')
      expect(tab.hasAttribute('title')).toBe(false)
      for (
        let anchor: HTMLElement | null = tab.querySelector('.salp-tab-label');
        anchor && anchor.getAttribute('role') !== 'tablist';
        anchor = anchor.parentElement
      ) {
        fireEvent.pointerEnter(anchor, { pointerType: 'mouse' })
      }
      vi.advanceTimersByTime(1000)
      flush()
      expect(screen.queryByRole('tooltip')).toBeNull()
    }
    const action = within(resources).getByRole('button', { name: 'Close manifest.json' })
    fireEvent.keyDown(document.body, { key: 'Tab' })
    action.focus()
    flush()
    expect(screen.getByRole('tooltip').textContent).toBe('Close')
    expect(action.getAttribute('aria-describedby')).toBe(screen.getByRole('tooltip').id)
  } finally {
    dispose()
    root.remove()
    vi.useRealTimers()
  }
})
