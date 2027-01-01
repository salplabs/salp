import { describe, expect, it } from 'vitest'
import { GUIDED_TOURS, type GuidedTourId } from './guidedTours'
import { guidedTourSteps, type TourEnvironment } from './guidedTourSteps'

const desktop: TourEnvironment = {
  desktop: true,
  os: 'windows',
  hasProject: true,
  minecraft: { edition: 'stable', state: 'missing', comMojang: null },
  server: 'unknown',
  serverNote: null,
  buildShortcut: 'Ctrl+B'
}

const steps = (env: Partial<TourEnvironment>) =>
  guidedTourSteps('first-mob', { ...desktop, ...env })
const ids = (env: Partial<TourEnvironment>) => steps(env).map(step => step.id)
const blocks = (step: { blocks: { text: string }[] }) =>
  step.blocks.map(block => block.text).join('\n')
const prose = (env: Partial<TourEnvironment>) =>
  steps(env)
    .flatMap(step => step.blocks.map(block => block.text))
    .join('\n')

describe('first mob tour', () => {
  it('walks from Create Feature through Build to both ways of playing on desktop', () => {
    for (const os of ['windows', 'mac', 'linux'] as const)
      expect(ids({ os })).toEqual([
        'welcome',
        'open-create-feature',
        'pick-base',
        'name-it',
        'build',
        'play-com-mojang',
        'play-dedicated-server',
        'world-sync'
      ])
    const text = prose({})
    expect(text).toContain('com.mojang')
    expect(text).toContain('Dedicated Server')
    expect(text).toContain('There are two ways to test')
  })

  it('opens Create Feature on the Entity kind and runs a real build', () => {
    const [, create, , , build] = steps({})
    expect(create!.actions?.[0]).toMatchObject({
      primary: true,
      command: { kind: 'action', id: 'file.createFeature.entity' }
    })
    expect(build!.actions?.[0]?.command).toEqual({ kind: 'action', id: 'work.build' })
    expect(build!.blocks[0]!.text).toContain('(Ctrl+B)')
  })

  const play = (minecraft: TourEnvironment['minecraft']) =>
    steps({ minecraft }).find(step => step.id === 'play-com-mojang')!

  it('says where builds land when this computer builds into Minecraft', () => {
    const step = play({ edition: 'stable', state: 'ready', comMojang: 'C:\\Bedrock\\com.mojang' })
    expect(step.actions?.map(action => action.id)).toEqual(['launch-minecraft'])
    expect(blocks(step)).toContain('builds into Minecraft at `C:\\Bedrock\\com.mojang`')
    expect(step.title).toBe('Play it: build into Minecraft')
  })

  it('offers a folder when Salp finds no Minecraft, naming the fallback folder', () => {
    const step = play({ edition: 'preview', state: 'missing', comMojang: null })
    expect(step.actions?.[0]?.command).toEqual({
      kind: 'action',
      id: 'work.chooseMinecraftFolder'
    })
    expect(blocks(step)).toContain('Salp has not found Minecraft Preview')
    expect(blocks(step)).toContain('`target/packs`')
  })

  it('offers to build into Minecraft again when this computer turned it off', () => {
    const step = play({ edition: 'stable', state: 'off', comMojang: null })
    expect(step.actions?.[0]?.command).toEqual({
      kind: 'action',
      id: 'work.minecraftSync.enable'
    })
    expect(blocks(step)).toContain('is off on this computer')
  })

  it('explains how the server runs on each platform', () => {
    const serverText = (env: Partial<TourEnvironment>) =>
      blocks(steps(env).find(step => step.id === 'play-dedicated-server')!)
    expect(serverText({ os: 'mac' })).toContain('virtual machine')
    expect(serverText({ os: 'windows' })).toContain('loopback')
    expect(serverText({ os: 'linux', server: 'native' })).not.toMatch(/virtual machine|loopback/)
    expect(serverText({ serverNote: 'Allow loopback once.' })).toContain('Allow loopback once.')
  })

  it('keeps only the com.mojang route where the server cannot run', () => {
    expect(ids({ os: 'linux', server: 'unsupported' })).not.toContain('play-dedicated-server')
    const text = prose({ server: 'unsupported' })
    expect(text).toContain('Dedicated Server is not available on this computer')
    expect(text).not.toContain('There are two ways to test')
  })

  it('ends at Build in the browser, which downloads the .mcaddon, and names both desktop routes', () => {
    expect(ids({ desktop: false })).toEqual([
      'welcome',
      'open-create-feature',
      'pick-base',
      'name-it',
      'build'
    ])
    const buildStep = steps({ desktop: false }).at(-1)!
    expect(buildStep.actions?.[0]?.command).toEqual({ kind: 'action', id: 'work.build' })
    const text = blocks(buildStep)
    expect(text).toContain('com.mojang')
    expect(text).toContain('Dedicated Server')
  })

  it('opens World Explorer without toggling it closed', () => {
    const worlds = steps({}).find(step => step.id === 'world-sync')!
    expect(worlds.actions?.[0]?.command).toEqual({ kind: 'pane', id: 'worlds' })
  })

  it('uses the platform submit shortcut', () => {
    expect(prose({ os: 'mac' })).toContain('⌘ Enter')
    expect(prose({ os: 'windows' })).toContain('Ctrl+Enter')
  })
})

describe('tour catalog', () => {
  it('gives each tour multiple steps with unique ids', () => {
    for (const tour of GUIDED_TOURS)
      for (const env of [desktop, { ...desktop, desktop: false, hasProject: false }]) {
        const stepIds = guidedTourSteps(tour.id, env).map(step => step.id)
        expect(new Set(stepIds).size, tour.id).toBe(stepIds.length)
        expect(stepIds.length, tour.id).toBeGreaterThan(1)
      }
  })

  it('offers every way in at once and runs none of them until one is picked', () => {
    expect(GUIDED_TOURS.find(tour => tour.id === 'get-started')!.requiresProject).toBe(false)
    const [first, ...rest] = guidedTourSteps('get-started', { ...desktop, hasProject: false })
    expect(first!.actions?.map(action => action.command)).toEqual([
      { kind: 'action', id: 'file.openFolder' },
      { kind: 'action', id: 'pack.import' },
      { kind: 'action', id: 'file.newProject' }
    ])
    for (const step of [first!, ...rest])
      for (const action of step.actions ?? []) {
        expect(action.primary, `${step.id}/${action.id}`).toBeFalsy()
        expect(action.then, `${step.id}/${action.id}`).toBe('finish')
      }
    expect(rest.map(step => step.id)).toEqual(['open', 'import', 'create'])
    expect(guidedTourSteps('get-started', desktop)[0]!.actions?.at(-1)?.command).toEqual({
      kind: 'action',
      id: 'file.manageProjects'
    })
  })

  it('lists getting-started tours before studio tours', () => {
    expect(GUIDED_TOURS.map(tour => [tour.id, tour.group])).toEqual([
      ['get-started', 'start'],
      ['first-mob', 'start'],
      ['model-studio', 'studio'],
      ['texture-studio', 'studio'],
      ['particle-studio', 'studio'],
      ['flow-studio', 'studio']
    ])
  })

  it('points each studio tour at its own studio', () => {
    const scoped = {
      'model-studio': ['[aria-label="Model Studio"]'],
      'texture-studio': ['[aria-label="Texture Studio"]'],
      'particle-studio': ['[aria-label="Particle '],
      'flow-studio': ['[aria-label="Flow ']
    } as const
    for (const [id, prefixes] of Object.entries(scoped))
      for (const step of guidedTourSteps(id as GuidedTourId, desktop))
        if (step.target)
          expect(
            prefixes.some(prefix => step.target!.startsWith(prefix)),
            `${id}/${step.id}`
          ).toBe(true)
  })

  it('mentions linking a projects folder only on desktop', () => {
    const open = (isDesktop: boolean) =>
      blocks(
        guidedTourSteps('get-started', { ...desktop, desktop: isDesktop }).find(
          step => step.id === 'open'
        )!
      )
    expect(open(true)).toContain('Link a projects folder')
    expect(open(false)).not.toContain('Link a projects folder')
  })
})
