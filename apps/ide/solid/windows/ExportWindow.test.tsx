import { fireEvent, render } from '@solidjs/testing-library'
import { screen } from '@testing-library/dom'
import { flush } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { ExportWindow } from './ExportWindow'
import type { ExportDependencies } from '../runtime/serviceContracts'

const channels = (name: string | null) => ({
  mcaddon: name,
  mcpack: name,
  mcworld: name,
  mctemplate: name
})

type Dialog = ExportDependencies['exportDialog']

function dialog(values: Partial<Dialog> = {}) {
  const run = vi.fn()
  const dialog: Dialog = {
    open: true,
    busy: false,
    error: null,
    packs: ['behaviorPack', 'resourcePack'],
    worlds: [{ name: 'Test world', path: 'worlds/test', location: 'project' }],
    worldDiscovery: 'ready',
    channels: { release: channels(null), development: channels('dev') },
    run,
    ...values
  }
  return { dialog, run }
}

it('exports every pack by default and a selection once packs are left out', async () => {
  const { dialog: exporting, run } = dialog()
  render(() => <ExportWindow dialog={exporting} />)
  flush()
  const form = (await screen.findByRole('checkbox', { name: 'Behavior pack' })).closest('form')!
  fireEvent.submit(form)
  expect(run).toHaveBeenLastCalledWith({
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
  expect(run).toHaveBeenLastCalledWith({
    format: 'mcaddon',
    packs: ['resourcePack'],
    channel: 'beta',
    development: false
  })
  fireEvent.click(screen.getByRole('checkbox', { name: 'Resource pack' }))
  flush()
  fireEvent.submit(form)
  expect(run).toHaveBeenCalledTimes(2)
  expect(screen.getByText('Select at least one pack.')).toBeTruthy()
})

it('overrides a profile pack selection when both packs are checked for .mcpack', async () => {
  const { dialog: exporting, run } = dialog()
  render(() => <ExportWindow dialog={exporting} />)
  flush()
  const format = await screen.findByText('.mcpack')
  fireEvent.click(format)
  flush()
  fireEvent.submit(format.closest('form')!)
  expect(run).toHaveBeenCalledExactlyOnceWith({
    format: 'mcpack',
    packs: ['behaviorPack', 'resourcePack'],
    development: false
  })
})

it('rejects an invalid channel before exporting', async () => {
  const { dialog: exporting, run } = dialog()
  render(() => <ExportWindow dialog={exporting} />)
  flush()
  const channel = (await screen.findByRole('textbox', {
    name: 'Export channel'
  })) as HTMLInputElement
  fireEvent.input(channel, { target: { value: 'Not Valid' } })
  flush()
  fireEvent.submit(channel.form!)
  expect(run).not.toHaveBeenCalled()
})

it('says where each source gets its versions, and that a channel replaces the manifests', async () => {
  const { dialog: exporting } = dialog()
  render(() => <ExportWindow dialog={exporting} />)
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
  const { dialog: exporting } = dialog({
    channels: { release: { ...channels(null), mcpack: 'beta' }, development: channels('dev') }
  })
  render(() => <ExportWindow dialog={exporting} />)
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
