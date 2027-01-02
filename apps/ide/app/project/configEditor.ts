import { parseProjectConfig, parseJsonc } from '@salplabs/ide-runtime/browser'
import type { WorkspaceDocuments } from '~/files/useWorkspaceDocuments'
import { editProjectJson } from '~/files/projectFiles'
import type { ProjectLifetime } from './projectOperation'

export function createConfigEditor(lifetime: ProjectLifetime, documents: WorkspaceDocuments) {
  /** Applies `edit` to `config.json` and saves it the way an editor does. */
  async function editProjectConfig(edit: (source: string, config: unknown) => string) {
    const operation = lifetime.capture()
    if (!operation) throw new Error('No project is open.')
    await editProjectJson(operation, documents, 'config.json', edit)
  }
  async function previewProjectConfig(edit: (source: string, config: unknown) => string) {
    const operation = lifetime.capture()
    if (!operation) return []
    const source = await operation.readText('config.json')
    const next = edit(source, await operation.run(() => parseJsonc(source)))
    return (await operation.run(() => parseProjectConfig(next))).profiles
  }
  return { editProjectConfig, previewProjectConfig }
}
