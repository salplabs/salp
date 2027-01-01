import { fireEvent, render } from '@solidjs/testing-library'
import { beforeEach, expect, it, vi } from 'vitest'
import { BuildMethodWindow } from './BuildMethodWindow'
import type { DeviceDependencies } from '../runtime/serviceContracts'

const choose = vi.fn()
beforeEach(() => vi.clearAllMocks())

function show(setup: string, games = ['Minecraft']) {
  const session = {
    buildMethod: { choosing: () => true, choose, cancel: vi.fn() },
    liveReload: { setup: () => setup },
    shell: { minecraftSync: { games: () => games } }
  } as unknown as DeviceDependencies
  return render(() => <BuildMethodWindow session={session} />)
}

it('connects Minecraft with the first build unless the user declines', async () => {
  const view = show('needed')
  expect(view.getByText(/Salp turns on “Attach Debugger on Load”/)).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: 'Build' }))
  expect(choose).toHaveBeenLastCalledWith('dev', true)
  const box = view.getByRole('checkbox', { name: /Reload my world/ })
  fireEvent.click(box)
  await vi.waitFor(() =>
    expect(box.getAttribute('aria-checked') ?? String((box as HTMLInputElement).checked)).toBe(
      'false'
    )
  )
  fireEvent.click(view.getByRole('button', { name: 'Build' }))
  expect(choose).toHaveBeenLastCalledWith('dev', false)
  view.unmount()
})

it('names every Minecraft it changes', () => {
  const one = show('needed')
  expect(one.getByText(/in Minecraft’s Creator settings\./)).toBeTruthy()
  one.unmount()
  const both = show('needed', ['Minecraft', 'Minecraft Preview'])
  expect(
    both.getByText(/in the Creator settings of Minecraft and Minecraft Preview\./)
  ).toBeTruthy()
  both.unmount()
})

it('replaces another debugger only when asked to', async () => {
  const view = show('otherDebugger')
  expect(view.getByText(/This replaces it/)).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: 'Build' }))
  expect(choose).toHaveBeenLastCalledWith('dev', false)
  fireEvent.click(view.getByRole('checkbox', { name: /Reload my world/ }))
  await vi.waitFor(() => {
    fireEvent.click(view.getByRole('button', { name: 'Build' }))
    expect(choose).toHaveBeenLastCalledWith('dev', true)
  })
  view.unmount()
})

it('asks nothing about Minecraft where that isn’t needed', async () => {
  const done = show('done')
  expect(done.queryByRole('checkbox')).toBeNull()
  fireEvent.click(done.getByRole('button', { name: 'Build' }))
  expect(choose).toHaveBeenLastCalledWith('dev', false)
  done.unmount()
  const view = show('needed')
  fireEvent.click(view.getByRole('radio', { name: /Phone or tablet/ }))
  await vi.waitFor(() => expect(view.queryByRole('checkbox')).toBeNull())
  fireEvent.click(view.getByRole('button', { name: 'Build' }))
  expect(choose).toHaveBeenLastCalledWith('device', false)
  view.unmount()
})
