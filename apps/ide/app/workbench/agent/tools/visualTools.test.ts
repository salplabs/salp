import { describe, expect, it, vi } from 'vite-plus/test'
import type { AgentWorkspace } from './tools'
import { executeIdeTool, scopeAgentWorkspace } from './tools'
import type { AgentVisualHost, ModelToolkit, ParticleToolkit } from './visualToolkit'
import { VisualPreviewError } from './visualToolkit'

const image = {
  width: 1,
  height: 1,
  data: new Uint8ClampedArray([255, 255, 255, 255]),
  colorSpace: 'srgb'
} as ImageData
function fixture() {
  const files = {
    'RP/model.geo.json': '{}',
    'RP/effect.json': '{"particle_effect":{"components":{}}}',
    'RP/clip.json': '{"animations":{}}'
  } as Record<string, string>
  const inspect = vi.fn(() => ({
    identifier: 'geometry.test',
    identifiers: ['geometry.test'],
    bounds: { min: [0, 0, 0], max: [1, 1, 1] },
    textureSize: [16, 16],
    bones: Array.from({ length: 45 }, (_, i) => ({
      name: `bone${i}`,
      parent: null,
      cubes: 0,
      pivot: [0, 0, 0],
      rotation: [0, 0, 0]
    })),
    faces: [],
    materials: [],
    diagnostics: []
  }))
  const render = vi.fn(async () => [{ image, label: 'frame' }])
  const model: ModelToolkit = { id: 'model', inspect, render }
  const particle: ParticleToolkit = {
    id: 'particle',
    preview: vi.fn(async () => ({
      frames: [{ image, label: 'particle' }],
      counts: [1],
      recipe: {
        identifier: 'demo:effect',
        texture: null,
        material: null,
        sections: { emit: 'Burst of 4' },
        events: [],
        linked: [{ effect: 'child', path: null }],
        curves: [],
        unknownComponents: []
      },
      diagnostics: []
    }))
  }
  let revision = '1'
  const host: AgentVisualHost = {
    toolkit: model,
    isCurrent: () => true,
    revision: () => revision,
    decode: vi.fn(async () => image),
    render: vi.fn(async () => 'iVBORw0KGgo=')
  }
  const workspace = {
    readText: vi.fn(async path => files[path] ?? null),
    readBytes: vi.fn(async () => new Uint8Array([1, 2])),
    visuals: vi.fn(async id => ({ ...host, toolkit: id === 'model' ? model : particle }))
  } as unknown as AgentWorkspace
  return {
    workspace,
    host,
    files,
    inspect,
    render,
    particle,
    bump: () => {
      revision = '2'
    }
  }
}

describe('bounded visual agent tools', () => {
  it('inspects without rendering and exposes complete page offsets', async () => {
    const f = fixture()
    const result = await executeIdeTool(f.workspace, 'InspectModel', { path: 'RP/model.geo.json' })
    expect(result.ok).toBe(true)
    const report = JSON.parse(result.output)
    expect(report.bones).toHaveLength(40)
    expect(report.boneTotal).toBe(45)
    expect(report.nextBoneOffset).toBe(40)
    expect(result.data?.revisions).toEqual([
      { path: 'RP/model.geo.json', after: expect.stringMatching(/^rev_/) }
    ])
    expect(f.render).not.toHaveBeenCalled()
    const last = await executeIdeTool(f.workspace, 'InspectModel', {
      path: 'RP/model.geo.json',
      bone_offset: 40
    })
    expect(JSON.parse(last.output).bones[0].name).toBe('bone40')
  })
  it('validates frame bounds before loading a toolkit', async () => {
    const f = fixture()
    for (const input of [
      { times: [NaN] },
      { times: [31] },
      { times: [0, 1], views: ['front', 'back', 'top'] },
      { views: ['invalid'] }
    ]) {
      expect(
        (await executeIdeTool(f.workspace, 'ViewModel', { path: 'RP/model.geo.json', ...input })).ok
      ).toBe(false)
    }
    expect(f.workspace.visuals).not.toHaveBeenCalled()
  })
  it('runs a client entity under a scenario, as the Play dock does', async () => {
    const f = fixture()
    const sources = { readText: vi.fn(), requestLightningFind: vi.fn() }
    vi.mocked(f.workspace.visuals!).mockImplementation(async () => ({
      ...f.host,
      geometrySources: sources
    }))
    const result = await executeIdeTool(f.workspace, 'ViewModel', {
      path: 'RP/model.geo.json',
      entity_path: 'RP/entity/pig.json',
      scenario: { 'query.is_moving': 1, is_baby: 1 },
      times: [1]
    })
    expect(result.ok).toBe(true)
    expect(f.render).toHaveBeenCalledWith(
      expect.objectContaining({
        entityPath: 'RP/entity/pig.json',
        scenario: { is_moving: 1, is_baby: 1 }
      })
    )
    const bad = await executeIdeTool(f.workspace, 'ViewModel', {
      path: 'RP/model.geo.json',
      scenario: { is_moving: 'yes' }
    })
    expect(bad.ok).toBe(false)
  })

  it('uses explicit texture snapshots and retries a bounded image size', async () => {
    const f = fixture()
    f.host.readBytes = vi.fn(async () => new Uint8Array([3]))
    vi.mocked(f.host.render).mockResolvedValueOnce('a'.repeat(700_001))
    const result = await executeIdeTool(f.workspace, 'ViewModel', {
      path: 'RP/model.geo.json',
      texture: 'RP/texture.png',
      times: [1, 0],
      views: ['front']
    })
    expect(result.ok).toBe(true)
    expect(f.workspace.readBytes).not.toHaveBeenCalled()
    expect(f.host.decode).toHaveBeenCalledWith('RP/texture.png', new Uint8Array([3]))
    expect(f.render).toHaveBeenCalledWith(
      expect.objectContaining({ times: [0, 1], views: ['front'], texture: image })
    )
    expect(f.host.render).toHaveBeenCalledTimes(2)
    expect(result.images).toHaveLength(1)
  })
  it.each(['text', 'revision', 'turn'])(
    'rejects stale %s work after rendering instead of publishing an image',
    async change => {
      const f = fixture()
      let current = true
      f.render.mockImplementationOnce(async () => {
        if (change === 'text') f.files['RP/model.geo.json'] = '{"changed":true}'
        else if (change === 'revision') f.bump()
        else current = false
        return [{ image, label: 'stale' }]
      })
      const result = await executeIdeTool(
        scopeAgentWorkspace(f.workspace, () => current),
        'ViewModel',
        { path: 'RP/model.geo.json' }
      )
      expect(result.ok).toBe(false)
      expect(result.images).toBeUndefined()
    }
  )
  it('reports a GPU-unavailable check without claiming a successful preview', async () => {
    const f = fixture()
    f.render.mockRejectedValueOnce(new VisualPreviewError('PREVIEW_UNAVAILABLE', 'No WebGL'))
    expect(
      await executeIdeTool(f.workspace, 'ViewModel', { path: 'RP/model.geo.json' })
    ).toMatchObject({
      ok: false,
      data: {
        version: 1,
        checks: [{ kind: 'preview', state: 'unavailable' }],
        error: { code: 'PREVIEW_UNAVAILABLE' }
      }
    })
  })
  it('bounds particle time, variables and seed, and reports the recipe', async () => {
    const f = fixture()
    for (const input of [
      { times: [5.1] },
      { seed: -1 },
      { variables: [] },
      { variables: { x: Infinity } }
    ])
      expect(
        (await executeIdeTool(f.workspace, 'PreviewParticle', { path: 'RP/effect.json', ...input }))
          .ok
      ).toBe(false)
    expect(f.particle.preview).not.toHaveBeenCalled()
    const result = await executeIdeTool(f.workspace, 'PreviewParticle', {
      path: 'RP/effect.json',
      seed: 42,
      times: [2, 0],
      variables: { speed: 3 }
    })
    expect(result.ok).toBe(true)
    expect(f.particle.preview).toHaveBeenCalledWith(
      expect.objectContaining({ seed: 42, times: [0, 2], variables: { speed: 3 } })
    )
    expect(JSON.parse(result.output).recipe).toMatchObject({
      sections: { emit: 'Burst of 4' },
      linked: [{ effect: 'child' }]
    })
  })
})
