import { render } from '@solidjs/web'
import { createSignal, flush } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Dialog } from '@salpland/ui'
import { WorkflowDialogs } from './WorkflowDialogs'
import type { WorkflowChoice, WorkflowRequest } from './contracts'

const disposers: Array<() => void> = []
afterEach(() => {
  disposers.splice(0).forEach(dispose => dispose())
  document.body.replaceChildren()
})
function request(overrides: Partial<WorkflowRequest> = {}): WorkflowRequest {
  return {
    id: 1,
    kind: 'dirty',
    title: 'Switch project',
    description: 'Save changes before switching projects?',
    busy: false,
    allowSave: true,
    files: [],
    count: 0,
    ...overrides
  }
}
function button(label: string, within: ParentNode = document): HTMLButtonElement {
  const found = [...within.querySelectorAll<HTMLButtonElement>('button')].find(
    item => item.textContent?.trim() === label
  )
  if (!found) throw new Error(`Missing button: ${label}`)
  return found
}
function dialog(title: string): HTMLElement | undefined {
  return [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].find(item =>
    item.textContent?.includes(title)
  )
}
function fixture(initial: WorkflowRequest, followup = false) {
  let publish!: (requests: readonly WorkflowRequest[]) => void
  let openFollowup!: () => void
  let nextInput: HTMLInputElement | undefined
  const calls: Array<{
    id: number
    choice: WorkflowChoice
    active: Element | null
    dialogs: number
  }> = []
  const opener = document.createElement('button')
  opener.textContent = 'Original command'
  const root = document.createElement('div')
  document.body.append(opener, root)
  opener.focus()
  const dispose = render(() => {
    const [requests, setRequests] = createSignal<readonly WorkflowRequest[]>([initial])
    const [nextOpen, setNextOpen] = createSignal(false)
    publish = setRequests
    openFollowup = () => setNextOpen(true)
    return (
      <>
        <WorkflowDialogs
          requests={requests()}
          onResolve={(id, choice) => {
            calls.push({
              id,
              choice,
              active: document.activeElement,
              dialogs: document.querySelectorAll('[role="dialog"]').length
            })
            if (followup) openFollowup()
          }}
        />
        <Dialog
          open={nextOpen()}
          onOpenChange={setNextOpen}
          title="Replacement workflow"
          initialFocus={() => nextInput}
        >
          <label>
            Project name
            <input
              ref={element => {
                nextInput = element
              }}
            />
          </label>
        </Dialog>
      </>
    )
  }, root)
  disposers.push(dispose)
  flush()
  return {
    calls,
    opener,
    publish,
    get nextInput() {
      return nextInput
    }
  }
}

// Polling here follows the headless dialog's asynchronous focus lifecycle, not a timer assertion.
async function settled() {
  await Promise.resolve()
  flush()
  await Promise.resolve()
  flush()
}

describe('native workflow dialogs', () => {
  it('hands a dirty decision over only after focus release and keeps the first rapid choice', async () => {
    const test = fixture(request())
    await settled()
    const original = dialog('Switch project')!
    await vi.waitFor(() => expect(original.contains(document.activeElement)).toBe(true))
    const save = button('Save', original)
    const discard = button("Don't save", original)
    save.click()
    discard.click()
    expect(test.calls).toEqual([])
    flush()
    await settled()
    await vi.waitFor(() => expect(test.calls).toHaveLength(1))
    expect(test.calls.map(({ id, choice }) => ({ id, choice }))).toEqual([
      { id: 1, choice: 'save' }
    ])
    expect(test.calls[0]!.active).toBe(test.opener)
    expect(test.calls[0]!.dialogs).toBe(0)
    expect(dialog('Switch project')).toBeUndefined()
  })

  it('opens a replacement dialog from a discard decision after the old modal releases isolation', async () => {
    const test = fixture(
      request({
        id: 2,
        kind: 'dirty',
        title: 'Discard edits',
        description: 'Revert all edits?',
        allowSave: false
      }),
      true
    )
    await settled()
    button('Discard changes').click()
    expect(test.calls).toEqual([])
    flush()
    await settled()
    await vi.waitFor(() => expect(test.calls).toHaveLength(1))
    expect(test.calls.map(({ id, choice }) => ({ id, choice }))).toEqual([
      { id: 2, choice: 'discard' }
    ])
    expect(test.calls[0]!.active).toBe(test.opener)
    expect(test.calls[0]!.dialogs).toBe(0)
    expect(dialog('Discard edits')).toBeUndefined()
    const replacement = dialog('Replacement workflow')!
    expect(replacement).toBeDefined()
    expect(replacement.closest('[aria-hidden="true"]')).toBeNull()
    await vi.waitFor(() => expect(document.activeElement).toBe(test.nextInput))
  })

  it('lists the packs of a folder and offers to create its config', async () => {
    const test = fixture(
      request({ kind: 'setup', title: 'Set up “Ruby”?', allowSave: false, files: ['Ruby BP'] })
    )
    await settled()
    const setup = dialog('Set up “Ruby”?')!
    expect(setup.textContent).toContain('Ruby BP')
    expect(setup.textContent).not.toContain('Discard')
    button('Create config.json', setup).click()
    flush()
    await settled()
    await vi.waitFor(() => expect(test.calls.map(call => call.choice)).toEqual(['create']))
  })

  it('keeps a failed close-save available for retry, blocks racing cancel, and defers explicit cancellation', async () => {
    const initial = request({
      id: 3,
      kind: 'close',
      title: 'Unsaved changes',
      files: ['one.json', 'two.json'],
      count: 2
    })
    const test = fixture(initial)
    await settled()
    const original = dialog('Unsaved changes')!
    const cancel = button('Cancel', original)
    button('Save All', original).click()
    cancel.click()
    expect(test.calls.map(call => call.choice)).toEqual(['save'])
    test.publish([{ ...initial, busy: true }])
    flush()
    expect(dialog('Unsaved changes')).toBe(original)
    expect(button('Cancel', original).disabled).toBe(true)
    original.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    )
    flush()
    await settled()
    expect(test.calls.map(call => call.choice)).toEqual(['save'])
    expect(dialog('Unsaved changes')).toBe(original)
    test.publish([{ ...initial, busy: false, files: ['two.json'], count: 1 }])
    flush()
    expect(original.textContent).not.toContain('one.json')
    expect(original.textContent).toContain('two.json')
    button('Save', original).click()
    expect(test.calls.map(call => call.choice)).toEqual(['save', 'save'])
    expect(dialog('Unsaved changes')).toBe(original)
    await settled()
    button('Cancel', original).click()
    expect(test.calls.map(call => call.choice)).toEqual(['save', 'save'])
    flush()
    await settled()
    await vi.waitFor(() => expect(test.calls).toHaveLength(3))
    expect(test.calls.map(call => call.choice)).toEqual(['save', 'save', 'cancel'])
    expect(test.calls[2]!.active).toBe(test.opener)
    expect(test.calls[2]!.dialogs).toBe(0)
  })

  it('omits Save for discard-only requests and treats Escape as one deferred cancel', async () => {
    const test = fixture(request({ id: 4, allowSave: false }))
    await settled()
    const original = dialog('Switch project')!
    expect(
      [...original.querySelectorAll('button')].some(item => item.textContent?.trim() === 'Save')
    ).toBe(false)
    expect(button('Discard changes', original)).toBeDefined()
    original.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    )
    expect(test.calls).toEqual([])
    flush()
    await settled()
    await vi.waitFor(() => expect(test.calls).toHaveLength(1))
    expect(test.calls.map(({ id, choice }) => ({ id, choice }))).toEqual([
      { id: 4, choice: 'cancel' }
    ])
    expect(test.calls[0]!.active).toBe(test.opener)
  })
})
