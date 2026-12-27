import { fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { describe, expect, it, vi } from 'vitest'
import type { GuidedTourId, TourEnvironment } from '~/shared/guidedTours'
import type { GuidedToursModel } from '../windows/contracts'
import { GuidedTours, tourTextRuns } from './GuidedTours'

const environment: TourEnvironment = {
  desktop: true,
  os: 'mac',
  hasProject: true,
  minecraft: { edition: 'stable', state: 'off', comMojang: null },
  server: 'virtual-machine',
  serverNote: null,
  buildShortcut: '⌘B'
}

function model(id: GuidedTourId, step = 0) {
  let state = { tour: { id, step } as { id: GuidedTourId; step: number } | null, environment }
  const listeners = new Set<() => void>()
  const commands = {
    setStep: vi.fn((next: number) => {
      state = { ...state, tour: state.tour && { ...state.tour, step: next } }
      listeners.forEach(listener => listener())
    }),
    close: vi.fn(() => {
      state = { ...state, tour: null }
      listeners.forEach(listener => listener())
    }),
    run: vi.fn()
  }
  const value: GuidedToursModel = {
    getSnapshot: () => state,
    subscribe: listener => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    commands
  }
  return { value, commands }
}

describe('GuidedTours', () => {
  it('opens Create Feature on Entity from the first mob tour and moves on', async () => {
    const tours = model('first-mob', 1)
    render(() => <GuidedTours model={tours.value} />)
    flush()
    expect(await screen.findByRole('dialog', { name: 'Open Create Feature' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Create Entity' }))
    flush()
    expect(tours.commands.run).toHaveBeenCalledExactlyOnceWith({
      kind: 'action',
      id: 'file.createFeature.entity'
    })
    expect(tours.commands.setStep).toHaveBeenCalledExactlyOnceWith(2)
    expect(await screen.findByRole('dialog', { name: 'Pick a mob to start from' })).toBeTruthy()
  })

  it('turns building into Minecraft back on from the play step, then shows the server route', async () => {
    const tours = model('first-mob', 5)
    render(() => <GuidedTours model={tours.value} />)
    flush()
    const play = await screen.findByRole('dialog', { name: 'Play it: build into Minecraft' })
    expect(play.textContent).toContain('is off on this computer')
    fireEvent.click(screen.getByRole('button', { name: 'Build into Minecraft' }))
    expect(tours.commands.run).toHaveBeenCalledExactlyOnceWith({
      kind: 'action',
      id: 'work.minecraftSync.enable'
    })
    expect(tours.commands.setStep).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    flush()
    const server = await screen.findByRole('dialog', { name: 'Or play on a Dedicated Server' })
    expect(server.textContent).toContain('virtual machine')
  })

  it('lets Get Started end on whichever way in the user picks', async () => {
    const tours = model('get-started')
    render(() => <GuidedTours model={tours.value} />)
    flush()
    await screen.findByRole('dialog', { name: 'Start with Salp' })
    fireEvent.click(screen.getByRole('button', { name: 'Open Folder' }))
    flush()
    expect(tours.commands.run).toHaveBeenCalledExactlyOnceWith({
      kind: 'action',
      id: 'file.openFolder'
    })
    expect(tours.commands.close).toHaveBeenCalledOnce()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })
})

it('renders strong and code runs from tour prose', () => {
  expect(tourTextRuns('Press **Build** in `config.json`.')).toEqual([
    { text: 'Press ', kind: 'plain' },
    { text: 'Build', kind: 'strong' },
    { text: ' in ', kind: 'plain' },
    { text: 'config.json', kind: 'code' },
    { text: '.', kind: 'plain' }
  ])
})
