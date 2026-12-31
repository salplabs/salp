import { fireEvent, render } from '@solidjs/testing-library'
import { screen, waitFor } from '@testing-library/dom'
import { createSignal, flush, OBSERVE, onSettled } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { describe, expect, it, vi } from 'vite-plus/test'
import { FileTab, Menu, TabAction, TabGroup, TabList, TabStrip, TabsRoot } from './index'

describe('file tab and tab group', () => {
  it('lets the shortcuts of the app through from a focused action', () => {
    const pressed = vi.fn((event: KeyboardEvent) => event.key)
    const selected = vi.fn()
    window.addEventListener('keydown', pressed)
    try {
      const view = render(() => (
        <TabsRoot value="other" onValueChange={selected}>
          <TabList ariaLabel="Files" variant="strip">
            <FileTab
              value="entity"
              label="entity.json"
              icon="file-json"
              onClose={() => {}}
              renderLeading={content => <TabAction label="Files">{content}</TabAction>}
            />
          </TabList>
        </TabsRoot>
      ))
      const action = view.getByRole('button', { name: 'Files' })
      fireEvent.keyDown(action, { key: 'p', metaKey: true })
      expect(pressed).toHaveReturnedWith('p')
      // Enter presses the action, not its tab.
      fireEvent.keyDown(action, { key: 'Enter' })
      expect(selected).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener('keydown', pressed)
    }
  })

  it('retains one owned leading action and one close slot while file status changes', () => {
    const capture = OBSERVE!.diagnostics.capture()
    const mounted = vi.fn(),
      removed = vi.fn(),
      selected = vi.fn(),
      opened = vi.fn(),
      closed = vi.fn()
    let update!: (saving: boolean) => unknown
    function Leading(props: { children: JSX.Element }) {
      mounted()
      onSettled(() => removed)
      return (
        <TabAction label="Files and actions" onClick={opened}>
          {props.children}
        </TabAction>
      )
    }
    try {
      const view = render(() => {
        const [saving, setSaving] = createSignal(false)
        update = setSaving
        return (
          <TabsRoot value="entity" onValueChange={selected}>
            <TabStrip>
              <TabList ariaLabel="Files" variant="strip">
                <FileTab
                  value="entity"
                  label="entity.json"
                  icon="file-json"
                  backIcon="file"
                  dirty
                  preview
                  saving={saving()}
                  onClose={closed}
                  renderLeading={content => <Leading>{content}</Leading>}
                />
              </TabList>
            </TabStrip>
          </TabsRoot>
        )
      })
      flush()
      const action = view.getByRole('button', { name: 'Files and actions' })
      const close = view.getByRole('button', { name: 'Close entity.json' })
      expect(view.container.querySelectorAll('[data-tab-close-slot]')).toHaveLength(1)
      expect(action.querySelectorAll('[data-file-tab-icon]')).toHaveLength(2)
      view.getByRole('img', { name: 'entity.json has unsaved changes' })
      expect(view.container.querySelector('[data-preview]')).not.toBeNull()
      fireEvent.pointerDown(action)
      fireEvent.click(action)
      fireEvent.click(close)
      expect(opened).toHaveBeenCalledOnce()
      expect(closed).toHaveBeenCalledOnce()
      expect(selected).not.toHaveBeenCalled()
      update(true)
      flush()
      expect(view.getByRole('button', { name: 'Files and actions' })).toBe(action)
      expect(view.getByRole('button', { name: 'Close entity.json' })).toBe(close)
      expect(view.queryByRole('img', { name: 'entity.json has unsaved changes' })).toBeNull()
      expect(action.querySelector('.salp-spinner')).not.toBeNull()
      expect(mounted).toHaveBeenCalledOnce()
      expect(removed).not.toHaveBeenCalled()
      expect(
        capture.events.filter(event =>
          /STRICT_READ_UNTRACKED|PRIMITIVE_IN_EFFECT_CALLBACK|NO_OWNER/.test(event.code)
        )
      ).toEqual([])
      view.unmount()
      expect(removed).toHaveBeenCalledOnce()
    } finally {
      capture.stop()
    }
  })

  it('keeps the room of the close button in every state, so it covers nothing and no tab changes its width', () => {
    const view = render(() => (
      <TabsRoot value="selected" onValueChange={() => {}}>
        <TabList ariaLabel="Files" variant="strip">
          <FileTab
            value="selected"
            label="a.json"
            kind="Flow"
            closeVisibility="always"
            onClose={() => {}}
          />
          <FileTab value="other" label="a.json" kind="Flow" onClose={() => {}} />
          <FileTab value="dirty" label="a.json" kind="Flow" dirty onClose={() => {}} />
        </TabList>
      </TabsRoot>
    ))
    const slots = [...view.container.querySelectorAll('[data-tab-close-slot]')]
    expect(slots).toHaveLength(3)
    for (const slot of slots) {
      expect(slot.classList.contains('absolute')).toBe(false)
      expect(slot.className).toBe(slots[0]!.className)
    }
  })

  it('lazily replaces expanded header and tabs with a counted representative', () => {
    const expandedMounted = vi.fn(),
      expandedRemoved = vi.fn(),
      collapsedMounted = vi.fn(),
      menu = vi.fn(),
      selected = vi.fn()
    function Expanded() {
      expandedMounted()
      onSettled(() => expandedRemoved)
      return <FileTab value="one" label="one.json" />
    }
    function Collapsed(props: { onExpand: () => void }) {
      collapsedMounted()
      return <FileTab value="one" label="Resources" collapsed count={3} onExpand={props.onExpand} />
    }
    const view = render(() => {
      const [expanded, setExpanded] = createSignal(true)
      return (
        <TabsRoot value="one" onValueChange={selected}>
          <TabStrip>
            <TabList ariaLabel="Grouped files" variant="strip">
              <TabGroup
                label="Resources"
                expanded={expanded()}
                onExpandedChange={setExpanded}
                count={3}
                headerActions={
                  <TabAction label="Resource actions" icon="ellipsis" onClick={menu} />
                }
                collapsed={<Collapsed onExpand={() => setExpanded(true)} />}
              >
                <Expanded />
              </TabGroup>
            </TabList>
          </TabStrip>
        </TabsRoot>
      )
    })
    flush()
    const actions = view.getByRole('button', { name: 'Resource actions' })
    expect(actions.closest('button button')).toBeNull()
    expect(expandedMounted).toHaveBeenCalledOnce()
    expect(collapsedMounted).not.toHaveBeenCalled()
    fireEvent.click(actions)
    expect(menu).toHaveBeenCalledOnce()
    fireEvent.click(view.getByRole('button', { name: 'Collapse group Resources, 3 open files' }))
    flush()
    expect(view.queryByRole('button', { name: 'Resource actions' })).toBeNull()
    expect(view.queryByRole('tab', { name: /one.json/ })).toBeNull()
    expect(view.getByRole('tab', { name: /Resources/ }).textContent).toContain('3')
    expect(collapsedMounted).toHaveBeenCalledOnce()
    expect(expandedRemoved).toHaveBeenCalledOnce()
    fireEvent.click(view.getByRole('button', { name: 'Expand tab group Resources' }))
    flush()
    view.getByRole('button', { name: 'Collapse group Resources, 3 open files' })
    expect(expandedMounted).toHaveBeenCalledTimes(2)
    expect(selected).not.toHaveBeenCalled()
  })

  it('combines title/shortcut hints with a real menu trigger while retaining refs and tab event isolation', async () => {
    const capture = OBSERVE!.diagnostics.capture()
    const selected = vi.fn(),
      run = vi.fn(),
      reference = vi.fn()
    const view = render(() => (
      <TabsRoot value="one" onValueChange={selected}>
        <TabList ariaLabel="Files" variant="strip">
          <FileTab
            value="one"
            label="one.json"
            renderLeading={content => (
              <Menu
                groups={[[{ id: 'save', label: 'Save file', onSelect: run }]]}
                ariaLabel="File actions"
                renderTrigger={attributes => (
                  <TabAction
                    {...attributes}
                    ref={[attributes.ref, reference]}
                    label="Files and actions"
                    shortcuts={['Control', 'K']}
                  >
                    {content}
                  </TabAction>
                )}
              />
            )}
          />
        </TabList>
      </TabsRoot>
    ))
    try {
      flush()
      const action = view.getByRole('button', { name: 'Files and actions' })
      expect(reference).toHaveBeenCalledWith(action)
      fireEvent.keyDown(document.body, { key: 'Tab' })
      action.focus()
      flush()
      const hint = screen.getByRole('tooltip')
      expect(hint.textContent).toContain('Files and actions')
      expect([...hint.querySelectorAll('kbd')].map(kbd => kbd.textContent)).toEqual(['Ctrl+K'])
      expect(action.getAttribute('aria-describedby')).toBe(hint.id)
      expect(action.hasAttribute('title')).toBe(false)
      fireEvent.keyDown(action, { key: 'ArrowDown' })
      flush()
      const item = await screen.findByRole('menuitem', { name: 'Save file' })
      const menu = item.closest('[role="menu"]')!
      expect(action.getAttribute('aria-controls')).toBe(menu.id)
      expect(menu.getAttribute('aria-labelledby')).toBe(action.id)
      expect(document.getElementById(action.id)).toBe(action)
      expect(selected).not.toHaveBeenCalled()
      fireEvent.keyDown(item, { key: 'Enter' })
      flush()
      await waitFor(() => expect(run).toHaveBeenCalledOnce())
      expect(document.activeElement).toBe(action)
      expect(selected).not.toHaveBeenCalled()
      expect(
        capture.events.filter(event =>
          /STRICT_READ_UNTRACKED|PRIMITIVE_IN_|NO_OWNER|REACTIVE_WRITE_IN_OWNED_SCOPE/.test(
            event.code
          )
        )
      ).toEqual([])
    } finally {
      view.unmount()
      capture.stop()
    }
  })

  it('forwards native tab attributes and guards all actions when disabled', () => {
    const close = vi.fn(),
      expand = vi.fn(),
      leading = vi.fn(),
      keyDown = vi.fn()
    const view = render(() => (
      <TabsRoot value="one" onValueChange={() => {}}>
        <TabList ariaLabel="Files" variant="strip">
          <FileTab
            value="one"
            label="Unavailable"
            disabled
            collapsed
            count={2}
            onClose={close}
            onExpand={expand}
            data-tab-id="one"
            draggable="true"
            controlsId="pane-one"
            onKeyDown={keyDown}
            renderLeading={content => (
              <TabAction label="Unavailable files" onClick={leading}>
                {content}
              </TabAction>
            )}
          />
        </TabList>
      </TabsRoot>
    ))
    flush()
    const tab = view.getByRole('tab')
    expect(tab.getAttribute('data-tab-id')).toBe('one')
    expect(tab.getAttribute('draggable')).toBe('true')
    expect(tab.getAttribute('aria-controls')).toBe('pane-one')
    for (const button of Array.from(tab.querySelectorAll('button'))) {
      expect(button.getAttribute('aria-disabled')).toBe('true')
      button.click()
    }
    fireEvent.keyDown(tab, { key: 'Enter' })
    expect(close).not.toHaveBeenCalled()
    expect(expand).not.toHaveBeenCalled()
    expect(leading).not.toHaveBeenCalled()
    expect(keyDown).not.toHaveBeenCalled()
  })
})
