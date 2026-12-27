import { fireEvent, render } from '@solidjs/testing-library'
import { screen } from '@testing-library/dom'
import { flush } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { ExportWindow } from './ExportWindow'
import type { ExportCommands, ExportModel, ExportSnapshot } from './exportContracts'

const channels = (name: string | null) => ({
  mcaddon: name,
  mcpack: name,
  mcworld: name,
  mctemplate: name
})

function model(snapshot: Partial<ExportSnapshot> = {}) {
  const commands = { close: vi.fn(), export: vi.fn() } satisfies ExportCommands
  const value: ExportSnapshot = {
    open: true,
    busy: false,
    error: null,
    packs: ['behaviorPack', 'resourcePack'],
    worlds: [{ name: 'Test world', path: 'worlds/test', location: 'project' }],
    worldDiscovery: 'ready',
    channels: { release: channels(null), development: channels('dev') },
    ...snapshot
  }
  const exportModel: ExportModel = {
    getSnapshot: () => value,
    subscribe: () => () => {},
    commands
  }
  return { exportModel, commands }
}

it('exports every pack by default and a selection once packs are left out', async () => {
  const { exportModel, commands } = model()
  render(() => <ExportWindow model={exportModel} />)
  flush()
  const form = (await screen.findByRole('checkbox', { name: 'Behavior pack' })).closest('form')!
  fireEvent.submit(form)
  expect(commands.export).toHaveBeenLastCalledWith({
    format: 'mcaddon',
    packs: ['behaviorPack', 'resourcePack'],
    development: false
  })
  fireEvent.click(screen.getByRole('checkbox', { name: 'Behavior pack' }))
  flush()
  fireEvent.input(screen.getByRole('textbox', { name: 'Export channel' }), {
    target: { value: 'beta' }
  })
  flush()
  fireEvent.submit(form)
  expect(commands.export).toHaveBeenLastCalledWith({
    format: 'mcaddon',
    packs: ['resourcePack'],
    channel: 'beta',
    development: false
  })
  fireEvent.click(screen.getByRole('checkbox', { name: 'Resource pack' }))
  flush()
  fireEvent.submit(form)
  expect(commands.export).toHaveBeenCalledTimes(2)
  expect(screen.getByText('Select at least one pack.')).toBeTruthy()
})

it('overrides a profile pack selection when both packs are checked for .mcpack', async () => {
  const { exportModel, commands } = model()
  render(() => <ExportWindow model={exportModel} />)
  flush()
  const format = await screen.findByText('.mcpack')
  fireEvent.click(format)
  flush()
  fireEvent.submit(format.closest('form')!)
  expect(commands.export).toHaveBeenCalledExactlyOnceWith({
    format: 'mcpack',
    packs: ['behaviorPack', 'resourcePack'],
    development: false
  })
})

it('rejects an invalid channel before exporting', async () => {
  const { exportModel, commands } = model()
  render(() => <ExportWindow model={exportModel} />)
  flush()
  const channel = (await screen.findByRole('textbox', {
    name: 'Export channel'
  })) as HTMLInputElement
  fireEvent.input(channel, { target: { value: 'Not Valid' } })
  flush()
  fireEvent.submit(channel.form!)
  expect(commands.export).not.toHaveBeenCalled()
})

it('says where each source gets its versions, and that a channel replaces the manifests', async () => {
  const { exportModel } = model()
  render(() => <ExportWindow model={exportModel} />)
  flush()
  const channel = (await screen.findByRole('textbox', {
    name: 'Export channel'
  })) as HTMLInputElement
  expect(screen.getByText(/with the UUIDs and versions in your manifests/)).toBeTruthy()
  fireEvent.input(channel, { target: { value: 'beta' } })
  flush()
  expect(screen.getByText(/on the beta export channel/)).toBeTruthy()
})

it('describes the channel of the chosen format', async () => {
  const { exportModel } = model({
    channels: { release: { ...channels(null), mcpack: 'beta' }, development: channels('dev') }
  })
  render(() => <ExportWindow model={exportModel} />)
  flush()
  const channel = (await screen.findByRole('textbox', {
    name: 'Export channel'
  })) as HTMLInputElement
  expect(channel.placeholder).toBe('None')
  fireEvent.click(screen.getByRole('radio', { name: '.mcpack' }))
  flush()
  expect(screen.getByText(/on the beta export channel/)).toBeTruthy()
  expect(channel.placeholder).toBe('beta')
})
