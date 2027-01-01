import { expect, it, vi } from 'vite-plus/test'
import type { CiReport } from '@salplabs/ide-runtime/browser'
import { createLocalCi } from './localCi'

const report = (overrides: Partial<CiReport> = {}): CiReport => ({
  version: 1,
  project: 'demo',
  profile: 'ci',
  event: { kind: 'local' },
  channel: null,
  check: {
    passed: true,
    denyWarnings: false,
    errors: 0,
    warnings: 0,
    filesChecked: 3,
    diagnostics: []
  },
  exports: [
    { format: 'mcaddon', file: 'demo-v1_0_0.mcaddon', version: '1.0.0', bytes: 10, sha256: 'x' }
  ],
  changes: null,
  error: null,
  ...overrides
})
const failed = report({
  check: {
    passed: false,
    denyWarnings: false,
    errors: 1,
    warnings: 1,
    filesChecked: 3,
    diagnostics: [
      { rule: 'a', category: 'project', severity: 'warning', message: 'Small' },
      {
        rule: 'b',
        category: 'language',
        severity: 'error',
        path: 'BP/a.json',
        message: 'Broken',
        range: {
          start: { line: 4, character: 2, offset: 9 },
          end: { line: 4, character: 3, offset: 10 }
        }
      }
    ]
  },
  exports: []
})

function setup(answer: () => Promise<CiReport>, dirty = 0) {
  let current = true
  const openFile = vi.fn()
  const add = vi.fn()
  const request = vi.fn(answer)
  const run = createLocalCi({
    capture: () =>
      ({ project: { origin: 'native', locationKey: '/demo' }, isCurrent: () => current }) as never,
    request,
    dirtyCount: () => dirty,
    toast: { add },
    openFile,
    showFiles: vi.fn()
  })
  return { run, add, request, openFile, retire: () => (current = false) }
}

it('says what CI would do', async () => {
  async function notice(result: CiReport) {
    const f = setup(async () => result)
    await f.run()
    return f.add.mock.calls[0]![0]
  }
  expect(await notice(report())).toMatchObject({
    title: 'CI would pass',
    description: 'demo-v1_0_0.mcaddon',
    color: 'success'
  })
  expect(await notice(failed)).toMatchObject({
    title: 'CI would fail with 1 error',
    description: 'BP/a.json:5: Broken'
  })
  expect(await notice(report({ error: 'No space', exports: [] }))).toMatchObject({
    title: 'CI would fail',
    description: 'No space'
  })
})

it('runs once at a time and leads to the report and the first error', async () => {
  const f = setup(async () => failed, 2)
  await Promise.all([f.run(), f.run()])
  expect(f.request).toHaveBeenCalledExactlyOnceWith('/demo')
  const toast = f.add.mock.calls[0]![0]
  expect(toast.description).toContain('2 files with unsaved changes')
  expect(toast.actions.map((action: { label: string }) => action.label)).toEqual([
    'Report',
    'First error'
  ])
  toast.actions[1].onClick()
  expect(f.openFile).toHaveBeenCalledWith('BP/a.json', 4, 2)
})

it('shows failures, but nothing of a project that was closed meanwhile', async () => {
  const broken = setup(async () => Promise.reject(new Error('Folder in use')))
  await broken.run()
  expect(broken.add.mock.calls[0]![0]).toMatchObject({ description: 'Folder in use' })
  const closed = setup(async () => report())
  const running = closed.run()
  closed.retire()
  await running
  expect(closed.add).not.toHaveBeenCalled()
})
