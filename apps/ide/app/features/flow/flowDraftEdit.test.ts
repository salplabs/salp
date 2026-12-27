import { describe, expect, it } from 'vitest'
import {
  applyFlowDraftEdit,
  removeFlowDraftPropertyItem,
  replaceFlowDraftValue
} from './flowDraftEdit'

describe('flow draft edits', () => {
  const draft = {
    id: 'draft-1',
    name: 'trigger',
    label: 'Trigger',
    value: { event: '', command: ['say hi'] }
  }

  it('updates nested draft values without mutating the original', () => {
    const next = replaceFlowDraftValue(draft, 'draft:draft-1/event', 'demo:go')!
    expect(next.value).toEqual({ event: 'demo:go', command: ['say hi'] })
    expect(draft.value).toEqual({ event: '', command: ['say hi'] })
  })

  it('supports adding and removing optional draft properties', () => {
    const withEvent = applyFlowDraftEdit(
      { ...draft, value: {} },
      { kind: 'set', pointer: 'draft:draft-1/event', value: '' }
    )!
    expect(withEvent.value).toEqual({ event: '' })
    expect(
      applyFlowDraftEdit(withEvent, { kind: 'remove', pointer: 'draft:draft-1/event' })!.value
    ).toEqual({})
  })

  it('adds, moves and removes array items in a draft', () => {
    const added = applyFlowDraftEdit(draft, {
      kind: 'append',
      pointer: 'draft:draft-1/command',
      value: ''
    })!
    expect(added.value).toEqual({ event: '', command: ['say hi', ''] })
    const moved = applyFlowDraftEdit(added, {
      kind: 'move',
      pointer: 'draft:draft-1/command/1',
      delta: -1
    })!
    expect(moved.value).toEqual({ event: '', command: ['', 'say hi'] })
    const removed = removeFlowDraftPropertyItem(added, 'draft:draft-1/command/0')!
    expect(removed.value).toEqual({ event: '', command: [''] })
  })

  it('replaces a scalar draft at its root and ignores other drafts', () => {
    expect(replaceFlowDraftValue({ ...draft, value: 'go' }, 'draft:draft-1', 'stop')!.value).toBe(
      'stop'
    )
    expect(replaceFlowDraftValue(draft, 'draft:draft-2/event', 'x')).toBeNull()
    expect(replaceFlowDraftValue(draft, 'draft:draft-10/event', 'x')).toBeNull()
  })

  it('reorders draft siblings and rejects targets in other drafts or parents', () => {
    const value = { command: ['say first', 'say second'], other: ['say elsewhere'] }
    const edit = {
      kind: 'reorder',
      pointer: 'draft:draft-1/command/0',
      target: 'draft:draft-1/command/1',
      placement: 'after'
    } as const
    const next = applyFlowDraftEdit({ ...draft, value }, edit)!
    expect(next.value).toEqual({ ...value, command: ['say second', 'say first'] })
    expect(value.command).toEqual(['say first', 'say second'])
    expect(
      applyFlowDraftEdit({ ...draft, value }, { ...edit, target: 'draft:draft-2/command/1' })
    ).toBeNull()
    expect(
      applyFlowDraftEdit({ ...draft, value }, { ...edit, target: 'draft:draft-10/command/1' })
    ).toBeNull()
    expect(
      applyFlowDraftEdit({ ...draft, value }, { ...edit, target: 'draft:draft-1/other/0' })
    ).toBeNull()
    const properties = applyFlowDraftEdit(draft, {
      kind: 'reorder',
      pointer: 'draft:draft-1/event',
      target: 'draft:draft-1/command',
      placement: 'after'
    })!
    expect(Object.keys(properties.value as object)).toEqual(['command', 'event'])
  })
})
