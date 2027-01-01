import { expect, it, vi } from 'vite-plus/test'
import type { FeatureGroup, LanguageServerConnection } from '@salplabs/ide-runtime/protocol'
import type { ProjectOperation } from '~/project/projectOperation'
import { createAgentInspectionHost } from './ideAgentInspection'

const groups: FeatureGroup[] = [
  {
    seedPath: 'BP/entities/cow.json',
    seedIdentifier: 'demo:cow',
    members: [
      { path: 'BP/entities/cow.json', kind: 'entity', role: 'seed', identifiers: ['demo:cow'] },
      {
        path: 'RP/entity/cow.json',
        kind: 'clientEntity',
        role: 'client',
        identifiers: ['demo:cow']
      }
    ]
  }
]
function fixture() {
  let current = true
  const connection = {
    ready: Promise.resolve(),
    query: vi.fn(async () => ({ type: 'projectRevision', revision: 9 }))
  } as unknown as LanguageServerConnection
  const exists = vi.fn(async (path: string) => path.startsWith('BP/'))
  const operation = {
    controller: { storageRevision: 2 },
    fs: { exists },
    isCurrent: () => current,
    async run<T>(work: () => Promise<T> | T): Promise<T> {
      if (!current) throw new Error('stale')
      const result = await work()
      if (!current) throw new Error('stale')
      return result
    }
  } as unknown as ProjectOperation
  const features = vi.fn(async () => ({ groups, revision: 'index-1', imports: 'ready' as const }))
  const host = createAgentInspectionHost({
    connection: () => connection,
    capture: owns => ({
      ...operation,
      async run(work) {
        if (owns && !owns()) throw new Error('stale')
        const result = await operation.run(work)
        if (owns && !owns()) throw new Error('stale')
        return result
      }
    }),
    features
  })
  return {
    host,
    exists,
    features,
    connection,
    retire: () => {
      current = false
    }
  }
}
it('pages shared graph membership with missing files and rejects stale continuation', async () => {
  const f = fixture()
  const first = await f.host.feature('BP/entities/cow.json', 0, 1)
  expect(first).toMatchObject({
    total: 2,
    nextOffset: 1,
    revision: '9:index-1',
    imports: 'ready',
    entries: [{ missing: false }]
  })
  const next = await f.host.feature('BP/entities/cow.json', 1, 1, first.revision)
  expect(next).toMatchObject({ total: 2, nextOffset: null, entries: [{ missing: true }] })
  await expect(f.host.feature('BP/entities/cow.json', 1, 1, 'old-index')).rejects.toThrow('stale')
})
it('stops a feature inspection if its project retires during a member existence read', async () => {
  const f = fixture()
  f.exists.mockImplementationOnce(async () => {
    f.retire()
    return true
  })
  await expect(f.host.feature('BP/entities/cow.json', 0, 50)).rejects.toThrow('stale')
})

it('rejects mixed feature pages when accepted source revisions advance during inspection', async () => {
  const f = fixture()
  vi.mocked(f.connection.query)
    .mockResolvedValueOnce({ type: 'projectRevision', revision: 9 })
    .mockResolvedValueOnce({ type: 'projectRevision', revision: 10 })
  await expect(f.host.feature('BP/entities/cow.json', 0, 50)).rejects.toThrow(
    'Project sources changed'
  )
})
