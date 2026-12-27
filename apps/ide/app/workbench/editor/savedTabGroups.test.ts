import { describe, expect, it, vi } from 'vitest'
import { createSavedTabGroupStore, type SavedTabGroup } from './savedTabGroups'

function group(id = 'one'): SavedTabGroup {
  return {
    id,
    name: 'My Files',
    label: 'My Files',
    featureKey: null,
    expanded: true,
    members: [
      { memberPath: 'a.ts', descriptor: { kind: 'file', path: 'a.ts', sourceDocument: true } },
      { memberPath: 'b.ts', descriptor: { kind: 'file', path: 'b.ts', sourceDocument: true } }
    ],
    activeMember: 1,
    recentMembers: [1, 0],
    createdAt: 1,
    updatedAt: 2
  }
}
function setup(initial?: string) {
  let source = initial
  const write = vi.fn(async (next: string) => {
    source = next
  })
  const io = {
    read: async () => {
      if (source === undefined) throw new DOMException('Missing', 'NotFoundError')
      return source
    },
    write
  }
  return { io, store: createSavedTabGroupStore(io), source: () => source, write }
}

describe('project saved tab group documents', () => {
  it('starts empty for a missing file and round-trips portable order, context, expansion and active member', async () => {
    const test = setup()
    expect(await test.store.list()).toEqual([])
    expect(test.write).not.toHaveBeenCalled()
    await test.store.save(group())
    expect(test.source()?.endsWith('\n')).toBe(true)
    expect(await createSavedTabGroupStore(test.io).list()).toEqual([group()])
    expect(JSON.parse(test.source()!)).toMatchObject({ version: 1 })
  })

  it('serializes concurrent mutations without losing saved groups', async () => {
    const test = setup()
    await Promise.all([test.store.save(group('first')), test.store.save(group('second'))])
    await Promise.all([test.store.rename('first', 'Renamed'), test.store.remove('second')])
    expect((await test.store.list()).map(item => [item.id, item.name])).toEqual([
      ['first', 'Renamed']
    ])
  })

  it('keeps a feature bookmark alias separate from its immutable feature name', async () => {
    const test = setup()
    await test.store.save({ ...group(), label: 'demo:cow', featureKey: 'feature:cow' })
    await test.store.rename('one', 'Working Set')
    expect(await test.store.list()).toEqual([
      expect.objectContaining({ name: 'Working Set', label: 'demo:cow', featureKey: 'feature:cow' })
    ])
  })

  it.each([
    'not json',
    JSON.stringify({ version: 99, groups: [] }),
    JSON.stringify({ version: 1, groups: [{ ...group(), members: [] }] })
  ])('preserves malformed existing project metadata', async source => {
    const test = setup(source)
    await expect(test.store.list()).rejects.toThrow()
    await expect(test.store.save(group('new'))).rejects.toThrow()
    expect(test.source()).toBe(source)
    expect(test.write).not.toHaveBeenCalled()
  })

  it.each(['source', 'content', 'bytes', 'documentId', 'objectUrl', 'projectPath'])(
    'rejects runtime or working-copy field %s before saving',
    async field => {
      const test = setup()
      const value = group()
      value.members[0]!.descriptor[field] = 'not portable'
      await expect(test.store.save(value)).rejects.toThrow('portable')
      expect(test.write).not.toHaveBeenCalled()
    }
  )

  it('recovers its mutation queue after a write failure and does not pretend a failed save persisted', async () => {
    const test = setup()
    test.write.mockRejectedValueOnce(new Error('Permission denied'))
    await expect(test.store.save(group())).rejects.toThrow('Permission denied')
    expect(await test.store.list()).toEqual([])
    await test.store.save(group())
    expect(await test.store.list()).toEqual([group()])
  })
})
