import { fireEvent, render } from '@solidjs/testing-library'
import { expect, it, vi } from 'vitest'
import { ReloadSettingRow } from './ReloadSettings'

it('covers Minecraft and the server', () => {
  const view = render(() => (
    <ReloadSettingRow policy="smart" onChange={vi.fn()} openServer={vi.fn()} />
  ))
  expect(view.getByText(/Minecraft on this computer and the Dedicated Server/)).toBeTruthy()
  expect(view.queryByRole('button', { name: 'Server settings' })).toBeNull()
  view.unmount()
})

it('says that the server doesn’t ask just because worlds do', () => {
  const view = render(() => (
    <ReloadSettingRow policy="ask" onChange={vi.fn()} openServer={vi.fn()} />
  ))
  expect(view.getByText(/The Dedicated Server restarts without asking/)).toBeTruthy()
  view.unmount()
})

it('says when the server has its own choice', () => {
  const openServer = vi.fn()
  const view = render(() => (
    <ReloadSettingRow policy="smart" server="manual" onChange={vi.fn()} openServer={openServer} />
  ))
  expect(view.getByText(/The Dedicated Server is set to Off instead/)).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: 'Server settings' }))
  expect(openServer).toHaveBeenCalledOnce()
  view.unmount()
})

it('says why a choice could not be saved', () => {
  const view = render(() => (
    <ReloadSettingRow policy="smart" error="Disk full" onChange={vi.fn()} openServer={vi.fn()} />
  ))
  expect(view.getByText('Disk full')).toBeTruthy()
  view.unmount()
})
