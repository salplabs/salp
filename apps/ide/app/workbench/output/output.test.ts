// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { createLifetime } from '~/shared/owner'
import { createScriptDebugger } from '~/workbench/debugger/scriptDebugger'
import { followChanges } from '../../../test/testState'
import { createOutput } from './output'

const clipboard = vi.hoisted(() => vi.fn(async (_text: string) => {}))
vi.mock('@salplabs/ui', async original => ({
  ...(await original<typeof import('@salplabs/ui')>()),
  writeClipboardText: clipboard
}))

const lifetimes: ReturnType<typeof createLifetime>[] = []
afterEach(() => {
  for (const lifetime of lifetimes.splice(0)) lifetime.dispose()
})

function fixture() {
  const lifetime = createLifetime()
  lifetimes.push(lifetime)
  const project = { current: {} }
  const reportError = vi.fn()
  const output = lifetime.run(() =>
    createOutput({
      host: {},
      debugger: {},
      minecraft: {},
      project: () => project.current,
      projectNow: () => project.current,
      reportError
    } as unknown as Parameters<typeof createOutput>[0])
  )!
  return { lifetime, project, reportError, output }
}

it('reports what fails at once or later', async () => {
  const { output, reportError } = fixture()
  output.run(() => {
    throw new Error('now')
  })
  output.run(() => Promise.reject(new Error('later')))
  clipboard.mockRejectedValueOnce(new Error('no clipboard'))
  expect(await output.copy('text')).toBe(false)
  expect(reportError.mock.calls.map(([cause]) => cause.message)).toEqual([
    'now',
    'later',
    'no clipboard'
  ])
  expect(await output.copy('text')).toBe(true)
})

it('says nothing about a project that is gone', async () => {
  const { lifetime, output, project, reportError } = fixture()
  const fail: ((cause: Error) => void)[] = []
  const start = () => output.run(() => new Promise((_, reject) => fail.push(reject)))
  start()
  project.current = {}
  fail[0]!(new Error('old project'))
  start()
  lifetime.dispose()
  fail[1]!(new Error('closed session'))
  await new Promise(resolve => setTimeout(resolve))
  expect(reportError).not.toHaveBeenCalled()
})

it('a line in the debugger console updates nothing but the console', async () => {
  const debug = createScriptDebugger(vi.fn(), vi.fn(), {
    project: () => null,
    build: async () => {}
  })
  const values = Object.defineProperties(
    {},
    Object.fromEntries(
      Object.keys(debug.snapshot()).map(key => [
        key,
        { enumerable: true, get: Reflect.get(debug, key) }
      ])
    )
  )
  const changed = await followChanges(values)
  expect(await changed(() => debug.log('log', 'tick'))).toEqual(['output'])
  expect(await changed(() => debug.addWatch('count'))).toEqual(['watches'])
})
