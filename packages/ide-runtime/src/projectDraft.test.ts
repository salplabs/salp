import { expect, it, vi } from 'vite-plus/test'
import { listProjectDrafts, openProjectDraft } from './projectDraft'

type Sent = { domain: string; request: { type: string; rootPath: string; since?: string } }
const sent: Sent[] = []
let stored: string[] = []

vi.mock('./tauriServiceTransport', () => ({
  tauriServiceRequest: async ({ domain, request }: Sent) => {
    sent.push({ domain, request })
    const draft = request.rootPath.split('/salp/.local/drafts/').slice(1).at(-1)
    if (draft && !stored.includes(draft))
      throw Object.assign(new Error('path not found'), { code: 'not-found' })
    switch (request.type) {
      case 'list':
        return { drafts: stored.map(id => ({ id, folder: id === 'two' })) }
      case 'open':
        stored.push((request as unknown as { id: string }).id)
        return {}
      case 'readText':
        return { contents: draft ? 'draft' : 'project' }
      case 'apply':
        return { paths: ['a.json'] }
      case 'changes':
        if (request.since)
          throw Object.assign(new Error('no such checkpoint'), { code: 'not-found' })
        return { changes: [{ path: 'a.json' }] }
      default:
        return {}
    }
  }
}))

const project = { id: 'p', origin: 'native', locationKey: '/project' } as const

it('reads the project until the first edit creates the draft, and again once it is gone', async () => {
  const draft = openProjectDraft(project, { id: 'one', title: 'One' })
  expect(await draft.readText('a.json')).toBe('project')
  expect(await draft.changes()).toEqual([])
  expect(await draft.check()).toMatchObject({ introduced: [] })
  expect(await draft.restore('turn')).toBe(false)
  await draft.discard()
  expect(sent.map(({ request }) => request.type)).toEqual(['list', 'readText'])
  expect(await listProjectDrafts(project)).toEqual([])

  await draft.apply([{ kind: 'write', path: 'a.json', text: 'draft' }])
  expect(await draft.readText('a.json')).toBe('draft')
  expect(sent.at(-1)!.request.rootPath).toBe('/project/salp/.local/drafts/one')

  // `salp draft keep` in a terminal finishes it.
  stored = []
  expect(await draft.changes()).toEqual([])
  expect(await draft.readText('a.json')).toBe('project')
  await draft.apply([{ kind: 'write', path: 'a.json', text: 'draft' }])
  expect(stored).toEqual(['one'])
})

it('starts again after another program finished the drafts it knew', async () => {
  stored = []
  const job = openProjectDraft(project, { id: 'job', title: 'Job' })
  const part = openProjectDraft(project, { id: 'part', title: 'Part', over: job })
  const edit = [{ kind: 'write', path: 'a.json', text: 'draft' } as const]
  await part.apply(edit)
  stored = []
  expect(await part.readText('a.json')).toBe('project')
  stored = ['job', 'part']
  await part.apply(edit)
  stored = []
  await part.apply(edit)
  expect(stored).toEqual(['job', 'part'])
})

it('still reads the draft when a checkpoint is gone', async () => {
  stored = []
  const draft = openProjectDraft(project, { id: 'one', title: 'One' })
  await draft.apply([{ kind: 'write', path: 'a.json', text: 'draft' }])
  expect(await draft.changes({ since: 'turn' })).toEqual([])
  expect(await draft.readText('a.json')).toBe('draft')
  expect(await draft.changes()).toHaveLength(1)
})

it('knows a folder an earlier session made', async () => {
  stored = ['one', 'two']
  const open = (id: string) => openProjectDraft(project, { id, title: id })
  expect(await open('one').hasFolder()).toBe(false)
  expect(await open('two').hasFolder()).toBe(true)
  expect(await open('three').hasFolder()).toBe(false)
})

it('stacks a draft on another, which is stored first', async () => {
  stored = []
  const job = openProjectDraft(project, { id: 'job', title: 'Job' })
  const part = openProjectDraft(project, { id: 'part', title: 'Part', over: job })
  expect(await part.readText('a.json')).toBe('project')
  expect(stored).toEqual([])
  await part.apply([{ kind: 'write', path: 'a.json', text: 'draft' }])
  expect(stored).toEqual(['job', 'part'])
  expect(sent.at(-1)!.request.rootPath).toBe(
    '/project/salp/.local/drafts/job/salp/.local/drafts/part'
  )
})
