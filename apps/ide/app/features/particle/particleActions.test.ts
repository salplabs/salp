import { resolveActionValue } from '~/workbench/editor/editorActions'
import { describe, expect, it, vi } from 'vitest'
import { createParticleEditorActions, type ParticleEditorActionState } from './particleActions'
import type { EditorPaneHandle } from '~/workbench/editor/editorRegistry'

function actionsFor(state: ParticleEditorActionState) {
  const pane: EditorPaneHandle = {
    panels: { toggle: vi.fn() },
    capabilities: {
      playback: {
        toggle: vi.fn(),
        stop: vi.fn(),
        reset: vi.fn()
      },
      assetLinks: {
        openSource: vi.fn(),
        openTexture: vi.fn()
      }
    },
    reload: vi.fn()
  }
  const groups = createParticleEditorActions(state, () => pane)
  return { pane, groups, actions: groups.flatMap(group => group.actions) }
}

describe('Particle Studio actions', () => {
  it('exposes transport, source, texture, reload, and panel actions', () => {
    const { actions, groups } = actionsFor({
      view: 'recipe',
      panels: {
        sizes: { recipe: 300, timeline: 280, preview: 0 },
        collapsed: { recipe: false, timeline: false, preview: false },
        open: { recipe: true, timeline: true, preview: true },
        activeMobileTab: 'preview'
      },
      playing: true,
      time: 0,
      cameraView: 'perspective',
      texturePath: 'RP/textures/particle/smoke.png'
    })

    expect(actions.map(action => action.id)).toEqual(
      expect.arrayContaining([
        'particle.playback.toggle',
        'particle.playback.reset',
        'particle.source.open',
        'particle.texture.edit',
        'particle.reload'
      ])
    )
    expect(groups.some(group => group.id === 'particle.panels')).toBe(true)
  })

  it('disables texture editing when no texture is resolved', () => {
    const { actions } = actionsFor({
      view: 'recipe',
      panels: { sizes: {}, collapsed: {}, open: {}, activeMobileTab: 'preview' },
      playing: false,
      time: 0,
      cameraView: 'perspective',
      texturePath: null
    })
    const texture = actions.find(action => action.id === 'particle.texture.edit')!
    expect(typeof texture.disabled === 'function' ? texture.disabled() : texture.disabled).toBe(
      true
    )
  })

  it('resolves panel capabilities when an action runs', () => {
    const pane: EditorPaneHandle = {}
    const groups = createParticleEditorActions(
      {
        view: 'recipe',
        panels: { sizes: {}, collapsed: {}, open: {}, activeMobileTab: 'preview' },
        playing: false,
        time: 0,
        cameraView: 'perspective',
        texturePath: null
      },
      () => pane
    )
    const toggle = vi.fn()
    pane.panels = { toggle }

    groups
      .find(group => group.id === 'particle.panels')!
      .actions.find(action => action.id === 'particle.panel.timeline')!
      .run?.()

    expect(toggle).toHaveBeenCalledWith('timeline')
  })
})

it('projects live playback and camera selection plus real preview diagnostics into its actions', () => {
  const diagnostics: import('@salplabs/particle-renderer/core').ParticleDiagnostic[] = [
    { severity: 'warning', code: 'texture-missing', message: 'Texture unavailable' }
  ]
  const state: ParticleEditorActionState = {
    view: 'recipe',
    panels: { sizes: {}, collapsed: {}, open: {}, activeMobileTab: 'preview' },
    playing: false,
    time: 0,
    cameraView: 'perspective',
    projection: 'perspective',
    texturePath: null,
    diagnostics
  }
  const { actions } = actionsFor(state)
  const effect = actions.find(action => action.id === 'particle.panel.recipe')!
  const playback = actions.find(action => action.id === 'particle.playback.toggle')!
  const front = actions.find(action => action.id === 'particle.camera.front')!
  const projection = actions.find(action => action.id === 'particle.camera.projection')!
  expect([playback.control, front.control, projection.control]).toEqual([
    'toggle',
    'toggle',
    'toggle'
  ])
  expect(resolveActionValue(playback.pressed, true)).toBe(false)
  expect(resolveActionValue(effect.badge, 0)).toBe(1)
  expect(resolveActionValue(effect.badgeColor, 'neutral')).toBe('warning')
  state.playing = true
  state.cameraView = 'front'
  state.projection = 'orthographic'
  diagnostics.push({
    severity: 'error',
    code: 'invalid-particle-document',
    message: 'Invalid source'
  })
  expect(resolveActionValue(playback.pressed, false)).toBe(true)
  expect(resolveActionValue(front.pressed, false)).toBe(true)
  expect(resolveActionValue(projection.pressed, false)).toBe(true)
  expect(resolveActionValue(effect.badge, 0)).toBe(2)
  expect(resolveActionValue(effect.badgeColor, 'neutral')).toBe('error')
  state.diagnostics = []
  expect(resolveActionValue(effect.badge, undefined)).toBeUndefined()
  expect(actions.find(action => action.id === 'particle.reload')?.control).toBeUndefined()
})
