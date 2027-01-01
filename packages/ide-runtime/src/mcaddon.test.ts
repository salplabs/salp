import { beforeEach, expect, it, vi } from 'vite-plus/test'
import { exportProject } from './mcaddon'
import type { ProjectSession } from './contracts'

const allocation = {
  identity: { channel: 'local-authority', version: [1, 0, 1] as [number, number, number] },
  authority: 'authority',
  label: 'local',
  project: 'project',
  authoredVersion: [1, 0, 0] as [number, number, number],
  sequence: 1,
  sourceDigest: 'hash'
}
const item = {
  report: { archives: [], packs: [], largest: [], warnings: [] },
  archives: [{ name: 'Demo.mcaddon', bytes: new Uint8Array([1, 2]) }],
  format: 'mcaddon' as const,
  version: allocation.identity.version,
  exportAllocation: allocation
}
const result = { stats: {} as never, exports: [item], exportLedger: 'next-ledger' }
const language = vi.hoisted(() => ({ languageExport: vi.fn() }))
const ledger = vi.hoisted(() => ({ persisted: [] as string[] }))
vi.mock('./runtimeKind', () => ({ detectRuntimeKind: () => 'web' }))
vi.mock('./languageOps', () => language)
vi.mock('./browserExportLedger', () => ({
  withBrowserExportLedger: async (
    work: (state: string) => Promise<{ value: unknown; ledger?: string; allocation: unknown }>
  ) => {
    const done = await work('saved-ledger')
    if (done.ledger) ledger.persisted.push(done.ledger)
    return { value: done.value, allocation: done.allocation }
  }
}))
beforeEach(() => {
  vi.clearAllMocks()
  ledger.persisted.length = 0
  language.languageExport.mockResolvedValue(result)
})

it('exports saved files through the browser ledger and forwards the settings', async () => {
  const directoryHandle = {} as FileSystemDirectoryHandle
  const exported = await exportProject({
    directoryHandle,
    format: 'mcpack',
    packs: ['behaviorPack'],
    channel: 'test'
  })
  expect(exported).toHaveLength(1)
  expect(exported[0]!.archives).toEqual(item.archives)
  expect(exported[0]!.allocation).toBe(allocation)
  expect(language.languageExport).toHaveBeenCalledExactlyOnceWith(directoryHandle, {
    format: 'mcpack',
    packs: ['behaviorPack'],
    channel: 'test',
    exportLedger: 'saved-ledger'
  })
  expect(ledger.persisted).toEqual(['next-ledger'])
})

it('exports an open session with the browser ledger', async () => {
  const exportSession = vi.fn(async () => result)
  const session = { exportSession } as unknown as ProjectSession
  const exported = await exportProject({ session, profile: 'dev' })
  expect(exported[0]!.format).toBe('mcaddon')
  expect(exportSession).toHaveBeenCalledExactlyOnceWith({
    profile: 'dev',
    exportLedger: 'saved-ledger'
  })
  expect(language.languageExport).not.toHaveBeenCalled()
  expect(ledger.persisted).toEqual(['next-ledger'])
})

it('returns every export of one request and persists the ledger once', async () => {
  const later = { ...item, exportAllocation: { ...allocation, sequence: 2 } }
  language.languageExport.mockResolvedValue({ ...result, exports: [item, later] })
  const exported = await exportProject({
    directoryHandle: {} as FileSystemDirectoryHandle,
    profile: 'beta'
  })
  expect(exported.map(project => project.allocation?.sequence)).toEqual([1, 2])
  expect(language.languageExport).toHaveBeenCalledOnce()
  expect(ledger.persisted).toEqual(['next-ledger'])
})

it('returns exports that keep their manifests’ versions, beside versioned ones', async () => {
  const { exportAllocation: _, ...authored } = {
    ...item,
    version: [1, 2, 0],
    versionReused: true
  }
  language.languageExport.mockResolvedValue({ ...result, exports: [item, authored] })
  const exported = await exportProject({ directoryHandle: {} as FileSystemDirectoryHandle })
  expect(exported[1]).toMatchObject({ version: [1, 2, 0], versionReused: true })
  expect(exported[1]!.allocation).toBeUndefined()
  expect(ledger.persisted).toEqual(['next-ledger'])
})

it('rejects browser export without a directory before building', async () => {
  await expect(
    exportProject({ format: 'mcworld', worldPath: 'worlds/demo' })
  ).rejects.toMatchObject({
    code: 'invalid-input'
  })
  expect(language.languageExport).not.toHaveBeenCalled()
})
