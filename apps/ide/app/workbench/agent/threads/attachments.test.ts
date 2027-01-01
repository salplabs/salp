import { describe, expect, it, vi } from 'vite-plus/test'
import type { OpenedFile } from '~/files/openedFiles'
import { createAgentAttachments } from './attachments'
import { executeIdeTool, type AgentWorkspace } from '../tools/tools'
import { attachmentName } from './attachmentPaths'
import { projectPath } from '../projectPaths'

function fixture() {
  const source = {
    readText: vi.fn(async () => 'project content'),
    readBytes: vi.fn(async () => new Uint8Array([1])),
    writeText: vi.fn(),
    writeBytes: vi.fn(),
    remove: vi.fn(),
    images: async () => ({
      decode: vi.fn(async () => ({ width: 256, height: 256 })),
      render: vi.fn(async () => 'encoded-image')
    })
  } as unknown as AgentWorkspace
  const attachments = createAgentAttachments()
  const workspace = attachments.wrap(source)
  const file = (
    id: string,
    name: string,
    bytes = new TextEncoder().encode('external context')
  ): OpenedFile => ({
    id,
    name,
    read: async () => bytes,
    write: vi.fn()
  })
  return { source, attachments, workspace, file }
}

describe('external agent attachments', () => {
  it('only reads names from attachment paths with an encoded name and a tool filename', () => {
    expect(attachmentName('__agent_attachments__/id/old.png')).toBeNull()
  })

  it.each(['reference:blue.txt', 'reference.txt ', '.git', '.', '..', '100% notes.txt'])(
    'reads an attachment named %j through Read while preserving its display name',
    async name => {
      const { attachments, workspace, file } = fixture()
      const path = attachments.add(file('reference', name))
      expect(projectPath(path)).toBe(path)
      expect(attachmentName(path)).toBe(name)
      const result = await executeIdeTool(workspace, 'Read', { path })
      expect(result.ok).toBe(true)
      expect(result.output).toContain('external context')
    }
  )

  it.each(['reference.png', 'reference:blue.png', 'reference.png ', '100% reference.PNG'])(
    'views an image named %j through ViewImage while preserving its display name',
    async name => {
      const { attachments, workspace, file } = fixture()
      const path = attachments.add(file('image', name, new Uint8Array([2, 3])))
      expect(projectPath(path)).toBe(path)
      expect(attachmentName(path)).toBe(name)
      const result = await executeIdeTool(workspace, 'ViewImage', { path })
      expect(result.ok).toBe(true)
      expect(result.images).toEqual([{ mimeType: 'image/png', data: 'encoded-image' }])
    }
  )

  it('reads text through the agent tool, deduplicates identities and separates identical names', async () => {
    const { source, attachments, workspace, file } = fixture()
    const first = file('first', 'notes.txt')
    const path = attachments.add(first)
    expect(attachments.add(first)).toBe(path)
    expect(attachments.add(file('second', 'notes.txt'))).not.toBe(path)
    const result = await executeIdeTool(workspace, 'Read', { path })
    expect(result.ok).toBe(true)
    expect(result.output).toContain('external context')
    expect(source.readText).not.toHaveBeenCalled()
    expect(await workspace.readText('BP/entity.json')).toBe('project content')
  })

  it('keeps attachments read-only and releases them on project retirement', async () => {
    const { source, attachments, workspace, file } = fixture()
    const path = attachments.add(file('first', 'notes.txt'))
    await expect(workspace.writeText(path, 'changed')).rejects.toThrow('read-only')
    await expect(workspace.writeBytes(path, new Uint8Array())).rejects.toThrow('read-only')
    await expect(workspace.remove(path)).rejects.toThrow('read-only')
    expect(source.writeText).not.toHaveBeenCalled()
    attachments.clear()
    expect(await workspace.readText(path)).toBeNull()
    expect(await workspace.readBytes!(path)).toBeNull()
    expect(source.readBytes).not.toHaveBeenCalled()
  })
})
