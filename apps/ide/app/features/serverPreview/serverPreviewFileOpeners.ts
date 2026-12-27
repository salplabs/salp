import type { FileOpenerDefinition, FileOpenerHost, FileOpenRequest } from '~/shared/fileOpeners'
import { resolveBedrockFileType } from '~/utils/bedrockFileTypes'
import { createServerBlockPreviewTab, createServerEntityPreviewTab } from './serverPreviewContracts'
import {
  supportsServerBlockPreviewType,
  supportsServerEntityPreviewType
} from './serverPreviewKinds'

type ServerPreviewKind = {
  label: string
  supportsType: (fileType: string | null | undefined) => boolean
  wrongType: string
  open: (documents: FileOpenerHost['documents'], input: { path: string; preview: boolean }) => void
}

async function openServerPreview(
  host: FileOpenerHost,
  request: FileOpenRequest,
  kind: ServerPreviewKind
): Promise<void> {
  const opened = host.project(request.path)
  if (!opened || request.isCurrent?.() === false) return
  const documents = host.documents
  const controller = documents.controller
  const sources = controller.sources
  const isCurrent = () =>
    host.project(request.path) === opened &&
    host.documents === documents &&
    documents.controller === controller &&
    sources.active &&
    controller.sources === sources &&
    request.isCurrent?.() !== false
  if (!isCurrent()) return
  host.showEditor()
  try {
    if (!isCurrent()) return
    const fileType = await resolveBedrockFileType(request.path)
    if (!isCurrent()) return
    if (!kind.supportsType(fileType)) {
      host.warn(`${kind.label} unavailable`, kind.wrongType)
      return
    }
    host.placeEditor({
      beside: request.beside,
      split: request.split ?? request.intent === 'explicit'
    })
    if (!isCurrent()) return
    kind.open(documents, { path: request.path, preview: request.preview ?? false })
  } catch (error) {
    if (isCurrent()) host.fail(`Could not open ${kind.label.toLowerCase()}`, error)
  }
}

const entityPreview: ServerPreviewKind = {
  label: 'Server entity preview',
  supportsType: supportsServerEntityPreviewType,
  wrongType: 'This file is not a behavior-pack entity definition.',
  open: (documents, input) => documents.openEditorTab(createServerEntityPreviewTab(input))
}

const blockPreview: ServerPreviewKind = {
  label: 'Server block preview',
  supportsType: supportsServerBlockPreviewType,
  wrongType: 'This file is not a behavior-pack block definition.',
  open: (documents, input) => documents.openEditorTab(createServerBlockPreviewTab(input))
}

export const serverPreviewFileOpeners: readonly FileOpenerDefinition[] = [
  {
    id: 'server-entity-preview',
    editorKinds: ['server-entity-preview'],
    actionId: 'explorer.serverEntityPreview',
    label: 'Server Entity Preview',
    sourceAction: {
      id: 'preview.viewServerEntity',
      title: 'Preview',
      category: 'Server Entity',
      keywords: ['entity', 'server', 'preview']
    },
    icon: 'i-lucide-box',
    supports: ({ fileType }) => supportsServerEntityPreviewType(fileType),
    open: (request, host) => openServerPreview(host, request, entityPreview)
  },
  {
    id: 'server-block-preview',
    editorKinds: ['server-block-preview'],
    actionId: 'explorer.serverBlockPreview',
    label: 'Server Block Preview',
    sourceAction: {
      id: 'preview.viewServerBlock',
      title: 'Preview',
      category: 'Server Block',
      keywords: ['block', 'server', 'preview']
    },
    icon: 'i-lucide-box',
    supports: ({ fileType }) => supportsServerBlockPreviewType(fileType),
    open: (request, host) => openServerPreview(host, request, blockPreview)
  }
]
