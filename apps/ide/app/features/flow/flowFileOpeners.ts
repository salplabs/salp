import { createFlowTab } from './flowContracts'
import { openSourceDocument } from '~/shared/documentOpeners'
import type { FileOpenerDefinition, FileOpenTarget } from '~/shared/fileOpeners'

const ENTITY_FILE = /(?:^|\/)entities\/[^/]+\.jsonc?$/i

export const isGenerationPath = (path: string) =>
  /(?:^|\/)(?:features|feature_rules)\/.+\.json$/i.test(path)

export function inGenerationPack(path: string, root: string) {
  const prefix = root ? root + '/' : ''
  return (
    path.startsWith(prefix) &&
    /^(features|feature_rules)\/.+\.json$/i.test(path.slice(prefix.length)) &&
    !path.split('/').includes('..')
  )
}

function packManifest({ fileType, path, behaviorPackRoot = 'BP' }: FileOpenTarget) {
  return (
    fileType === 'manifest' &&
    path.toLowerCase() === behaviorPackRoot.toLowerCase() + '/manifest.json'
  )
}

export const flowFileOpeners: readonly FileOpenerDefinition[] = [
  {
    id: 'flow',
    editorKinds: ['flow'],
    actionId: 'explorer.flow',
    label: 'Flow Editor',
    icon: 'i-lucide-git-branch',
    sourceAction: {
      id: 'flow.open',
      title: 'Open Flow Editor',
      category: 'Flow',
      keywords: ['flow', 'entity', 'component', 'event', 'graph', 'feature', 'world generation']
    },
    supports: ({ fileType }) =>
      fileType === 'entity' || fileType === 'feature' || fileType === 'featureRule',
    open: (request, host) =>
      openSourceDocument(
        host,
        request.path,
        'Could not open Flow Editor',
        (input, documents) => {
          const path = input.path
          if (
            !ENTITY_FILE.test(path) &&
            !(
              (request.fileType === 'feature' || request.fileType === 'featureRule') &&
              isGenerationPath(path)
            )
          )
            throw new Error(
              'Flow Editor only supports behavior-pack entities and world generation files.'
            )
          documents.openSourceEditor(input, document =>
            createFlowTab({ path: document.path, documentId: document.id })
          )
        },
        request
      )
  },
  {
    id: 'world-generation',
    editorKinds: ['flow'],
    label: 'World generation',
    icon: 'i-lucide-git-branch',
    actionId: 'explorer.worldGeneration',
    supports: packManifest,
    open: async (request, host) => {
      const project = host.project(request.path)
      if (
        !project ||
        !packManifest({
          ...request,
          behaviorPackRoot: host.structureRoot(request.path) ?? request.behaviorPackRoot
        })
      )
        return
      const root = request.path.slice(0, request.path.lastIndexOf('/'))
      try {
        const paths = await host.modelPreviewContext()?.listFiles?.()
        if (host.project(request.path) !== project || request.isCurrent?.() === false) return
        const first = paths?.filter(path => inGenerationPack(path, root)).sort()[0]
        if (!first)
          return host.warn('World generation', 'Open a pack with features or feature rules.')
        await openSourceDocument(
          host,
          first,
          'Could not open world generation',
          (input, documents) => {
            documents.openSourceEditor(input, document =>
              createFlowTab({ path: document.path, documentId: document.id, overview: true })
            )
          },
          request
        )
      } catch (error) {
        if (host.project(request.path) === project && request.isCurrent?.() !== false)
          host.fail('Could not list world generation files', error)
      }
    }
  }
]
