import { PROTOCOL_VERSION } from '@salplabs/ide-runtime/protocol'
import type { Request } from '@salplabs/ide-runtime/desktop'
import { decodeFrame, encodeFrame } from '@salplabs/protocol'

export const GLOBAL_EXTENSION_ROOT = '/extensions'

/** In-memory native host; discovery, the desktop adapter and protocol routing stay real. */
export function createExtensionDiscoveryHost() {
  const roots = new Map<string, Map<string, string>>()
  const counts = { protocolInfo: 0, globalRoot: 0, list: 0, manifest: 0, theme: 0, remove: 0 }
  const files = (root: string) => {
    let value = roots.get(root)
    if (!value) roots.set(root, (value = new Map()))
    return value
  }
  function addExtension(root: string, id: string, name = id, prefix = '') {
    const target = files(root)
    target.set(
      `${prefix}${id}/manifest.json`,
      JSON.stringify({
        id,
        name,
        version: '1.0.0',
        contributes: {
          themes: ['dark', 'light'].map(mode => ({
            id: mode,
            label: mode,
            path: `themes/${mode}.json`
          }))
        }
      })
    )
    for (const mode of ['dark', 'light']) {
      target.set(
        `${prefix}${id}/themes/${mode}.json`,
        JSON.stringify({
          schemaVersion: 1,
          mode,
          ui: { background: '#171717' },
          editor: {
            background: '#171717',
            foreground: '#eeeeee',
            selection: '#000000',
            activeLine: '#000000',
            cursor: '#eeeeee',
            gutter: '#555555',
            syntax: {}
          }
        })
      )
    }
  }
  /** The native `invoke` port: service requests arrive as `salp_dispatch` frames. */
  async function invoke(command: string, args?: unknown): Promise<unknown> {
    if (command === 'global_extension_root') {
      counts.globalRoot++
      return GLOBAL_EXTENSION_ROOT
    }
    if (command !== 'salp_dispatch') throw new Error(`Unexpected command: ${command}`)
    return encodeFrame(await service(decodeFrame<Request>(args as Uint8Array))).buffer
  }
  async function service(envelope: Request): Promise<unknown> {
    if (envelope.domain === 'project' && envelope.request.type === 'protocolInfo') {
      counts.protocolInfo++
      return {
        domain: 'project',
        response: { type: 'protocolInfo', protocolVersion: PROTOCOL_VERSION, capabilities: [] }
      }
    }
    if (envelope.domain !== 'fs') throw new Error(`Unexpected domain: ${envelope.domain}`)
    const request = envelope.request
    const target = files(request.rootPath)
    if (request.type === 'listEntries') {
      counts.list++
      const prefix = request.path ? `${request.path}/` : ''
      const names = [
        ...new Set(
          [...target.keys()]
            .filter(path => path.startsWith(prefix))
            .map(path => path.slice(prefix.length).split('/')[0]!)
        )
      ]
      return {
        domain: 'fs',
        response: {
          type: 'entries',
          entries: names.map(name => ({ name, path: `${prefix}${name}`, kind: 'directory' }))
        }
      }
    }
    if (request.type === 'readText') {
      counts[request.path.endsWith('/manifest.json') ? 'manifest' : 'theme']++
      const contents = target.get(request.path)
      if (contents === undefined) throw new Error(`Missing fixture file: ${request.path}`)
      return { domain: 'fs', response: { type: 'text', contents } }
    }
    if (request.type === 'removePath') {
      counts.remove++
      for (const path of target.keys())
        if (path === request.path || path.startsWith(`${request.path}/`)) target.delete(path)
      return { domain: 'fs', response: { type: 'empty' } }
    }
    throw new Error(`Unexpected filesystem operation: ${request.type}`)
  }
  return { roots, counts, addExtension, invoke }
}

export { memoryStorage as createMemoryStorage } from '../../../test/memoryStorage'
