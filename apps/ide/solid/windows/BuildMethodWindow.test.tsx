import { fireEvent, render } from '@solidjs/testing-library'
import { beforeEach, expect, it, vi } from 'vitest'
import { BuildMethodWindow } from './BuildMethodWindow'
import type { DeviceSnapshot } from './deviceContracts'

const commands = {
  close: vi.fn(),
  stop: vi.fn(),
  copy: vi.fn(),
  chooseMethod: vi.fn(),
  cancelChoice: vi.fn()
}
beforeEach(() => vi.clearAllMocks())

function show(offersMinecraft: boolean, replacesDebugger = false, games = ['Minecraft']) {
  const snapshot = {
    open: false,
    busy: false,
    error: null,
    status: {},
    choosing: true,
    offersMinecraft,
    replacesDebugger,
    games
  } as DeviceSnapshot
  return render(() => (
    <BuildMethodWindow
      model={{ getSnapshot: () => snapshot, subscribe: () => () => {}, commands }}
    />
  ))
}

it('connects Minecraft with the first build unless the user declines', async () => {
  const view = show(true)
  expect(view.getByText(/Salp turns on “Attach Debugger on Load”/)).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: 'Build' }))
  expect(commands.chooseMethod).toHaveBeenLastCalledWith('dev', true)
  const box = view.getByRole('checkbox', { name: /Reload my world/ })
  fireEvent.click(box)
  await vi.waitFor(() =>
    expect(box.getAttribute('aria-checked') ?? String((box as HTMLInputElement).checked)).toBe(
      'false'
    )
  )
  fireEvent.click(view.getByRole('button', { name: 'Build' }))
  expect(commands.chooseMethod).toHaveBeenLastCalledWith('dev', false)
  view.unmount()
})

it('names every Minecraft it changes', () => {
  const one = show(true)
  expect(one.getByText(/in Minecraft’s Creator settings\./)).toBeTruthy()
  one.unmount()
  const both = show(true, false, ['Minecraft', 'Minecraft Preview'])
  expect(
    both.getByText(/in the Creator settings of Minecraft and Minecraft Preview\./)
  ).toBeTruthy()
  both.unmount()
})

it('replaces another debugger only when asked to', async () => {
  const view = show(true, true)
  expect(view.getByText(/This replaces it/)).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: 'Build' }))
  expect(commands.chooseMethod).toHaveBeenLastCalledWith('dev', false)
  fireEvent.click(view.getByRole('checkbox', { name: /Reload my world/ }))
  await vi.waitFor(() => {
    fireEvent.click(view.getByRole('button', { name: 'Build' }))
    expect(commands.chooseMethod).toHaveBeenLastCalledWith('dev', true)
  })
  view.unmount()
})

it('asks nothing about Minecraft where that isn’t needed', async () => {
  const done = show(false)
  expect(done.queryByRole('checkbox')).toBeNull()
  fireEvent.click(done.getByRole('button', { name: 'Build' }))
  expect(commands.chooseMethod).toHaveBeenLastCalledWith('dev', false)
  done.unmount()
  const view = show(true)
  fireEvent.click(view.getByRole('radio', { name: /Phone or tablet/ }))
  await vi.waitFor(() => expect(view.queryByRole('checkbox')).toBeNull())
  fireEvent.click(view.getByRole('button', { name: 'Build' }))
  expect(commands.chooseMethod).toHaveBeenLastCalledWith('device', false)
  view.unmount()
})
