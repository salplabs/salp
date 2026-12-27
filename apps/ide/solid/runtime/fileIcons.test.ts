import { createRoot, createSignal, flush, type Signal } from '@solidjs/signals'
import { expect, it, vi } from 'vite-plus/test'
import { createFileIcons } from './fileIcons'

it('resolves each path once per change and publishes requests from one turn together', () => {
  const types = new Map<string, Signal<string>>()
  const type = (path: string) => {
    let signal = types.get(path)
    if (!signal) types.set(path, (signal = createSignal('file')))
    return signal
  }
  const hidden = createSignal<string | null>(null)
  const resolve = vi.fn((path: string) => ({ icon: type(path)[0]() }))
  const paths = Array.from({ length: 500 }, (_, index) => `BP/${index}.json`)
  for (const path of paths) type(path)
  const { files, dispose } = createRoot(dispose => ({
    files: createFileIcons(resolve, path => path !== hidden[0]()),
    dispose
  }))
  expect(files.icons()).toEqual({})
  for (const path of [...paths, ...paths]) files.request(path)
  flush()
  expect(Object.keys(files.icons())).toEqual(paths)
  expect(resolve).toHaveBeenCalledTimes(500)

  // The classifier answers every path, one publish at a time.
  for (const path of paths) {
    type(path)[1]('entity')
    flush()
    files.icons()
  }
  expect(resolve).toHaveBeenCalledTimes(1000)
  expect(files.icons()[paths[7]!]).toEqual({ icon: 'entity' })

  files.request('BP/late.json')
  type('BP/late.json')
  flush()
  expect(files.icons()['BP/late.json']).toEqual({ icon: 'file' })
  expect(resolve).toHaveBeenCalledTimes(1001)

  hidden[1](paths[0]!)
  flush()
  expect(files.icons()[paths[0]!]).toBeUndefined()
  expect(resolve).toHaveBeenCalledTimes(1001)

  files.clear()
  flush()
  expect(files.icons()).toEqual({})
  dispose()
})
