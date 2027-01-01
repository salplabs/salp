import { expect, it, vi } from 'vite-plus/test'
import { sanitizeToolResult } from '@salplabs/agent-host/toolBroker'
import { applyAgentEvent } from '../threads/transcript'
import { imageViewSize, viewImage, type AgentImageHost } from './imageTools'
import { executeIdeTool, type AgentWorkspace } from './tools'

function workspace(files: Record<string, Uint8Array>, host?: AgentImageHost): AgentWorkspace {
  return {
    readBytes: async path => files[path] ?? null,
    readText: async () => null,
    ...(host ? { images: async () => host } : {})
  } as Partial<AgentWorkspace> as AgentWorkspace
}

it('shrinks large images to fit and enlarges tiny ones by a whole factor', () => {
  expect(imageViewSize(4000, 2000)).toEqual({ width: 1024, height: 512 })
  expect(imageViewSize(16, 16)).toEqual({ width: 256, height: 256 })
  expect(imageViewSize(64, 32)).toEqual({ width: 256, height: 128 })
  expect(imageViewSize(300, 500)).toEqual({ width: 300, height: 500 })
})

it('shows a project image and halves it until it fits the result budget', async () => {
  const host: AgentImageHost = {
    decode: async () => ({ width: 2048, height: 2048 }) as ImageData,
    render: vi.fn(async (_, width: number) => (width > 512 ? 'A'.repeat(800_000) : 'iVBORw0KGgo='))
  }
  const result = await viewImage(workspace({ 'RP/shot.jpg': new Uint8Array([1]) }, host), {
    path: 'RP/shot.jpg'
  })
  expect(result).toMatchObject({
    ok: true,
    output: 'RP/shot.jpg: 2048×2048 px, shown at 512×512.',
    images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }]
  })
  expect(host.render).toHaveBeenCalledTimes(2)
})

it('refuses paths that are not images, missing files and hosts without a codec', async () => {
  const host: AgentImageHost = { decode: vi.fn(), render: vi.fn() }
  expect(await viewImage(workspace({}, host), { path: 'BP/manifest.json' })).toMatchObject({
    ok: false,
    output: expect.stringContaining('not a PNG')
  })
  expect(await viewImage(workspace({}, host), { path: '../outside.png' })).toMatchObject({
    ok: false
  })
  expect(await viewImage(workspace({}, host), { path: 'RP/missing.png' })).toMatchObject({
    ok: false,
    data: { error: { code: 'FILE_NOT_FOUND' } }
  })
  expect(await viewImage(workspace({}), { path: 'RP/a.png' })).toMatchObject({
    ok: false,
    output: expect.stringContaining('not available')
  })
})

it('points Read at ViewImage for image files', async () => {
  expect(await executeIdeTool(workspace({}), 'Read', { path: 'RP/pack_icon.png' })).toMatchObject({
    ok: false,
    output: expect.stringContaining('use ViewImage')
  })
})

it('keeps a large successful preview through the IDE transcript', async () => {
  const data = 'A'.repeat(700_000)
  const host: AgentImageHost = {
    decode: async () => ({ width: 1024, height: 1024 }) as ImageData,
    render: async () => data
  }
  const result = sanitizeToolResult(
    await viewImage(workspace({ 'RP/shot.jpg': new Uint8Array([1]) }, host), {
      path: 'RP/shot.jpg'
    })
  )
  expect(result.images).toHaveLength(1)
  const event = {
    type: 'tool' as const,
    id: 'view',
    name: 'ViewImage',
    summary: 'RP/shot.jpg',
    status: 'done' as const,
    images: result.images
  }
  expect(new TextEncoder().encode(JSON.stringify(event)).length).toBeLessThan(1_000_000)
  expect(applyAgentEvent([], event)[0]!.images).toEqual(result.images)
})
