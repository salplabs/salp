import type { FileOpenerDefinition, FileOpenerHost, FileOpenRequest } from '~/shared/fileOpeners'
import { resolveBedrockFileType } from '~/utils/bedrockFileTypes'
import { supportsParticlePreviewType } from './particleKinds'
import { createParticleEditTab, createParticlePreviewTab } from './particleContracts'

function captureParticleOpening(host: FileOpenerHost, request: FileOpenRequest) {
  const opened = host.project(request.path)
  if (!opened) return null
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
  return isCurrent() ? { documents, isCurrent } : null
}

async function openParticlePreview(host: FileOpenerHost, request: FileOpenRequest): Promise<void> {
  const owner = captureParticleOpening(host, request)
  if (!owner) return
  host.showEditor()
  try {
    if (!owner.isCurrent()) return
    host.placeEditor({
      beside: request.beside,
      split: request.split ?? request.intent === 'explicit'
    })
    if (!owner.isCurrent()) return
    owner.documents.openEditorTab(
      createParticlePreviewTab({ path: request.path, preview: request.preview ?? false })
    )
  } catch (error) {
    if (owner.isCurrent()) host.fail('Could not open particle preview', error)
  }
}

async function openParticleEdit(host: FileOpenerHost, request: FileOpenRequest): Promise<void> {
  const owner = captureParticleOpening(host, request)
  if (!owner) return
  const { documents, isCurrent } = owner
  host.showEditor()
  const { path } = request
  try {
    if (!isCurrent()) return
    const fileType = await resolveBedrockFileType(path)
    if (!isCurrent()) return
    if (!supportsParticlePreviewType(fileType)) {
      host.warn('Particle Studio unavailable', 'This file is not a particle definition.')
      return
    }
    host.placeEditor({ beside: request.beside })
    if (!isCurrent()) return
    const existing = documents.getByPath(path)
    documents.openEditorTab(
      createParticleEditTab({
        path,
        title: existing?.path.split('/').pop(),
        testEntity: request.testEntity
      }),
      tab => {
        if (request.testEntity) tab.testEntity = { ...request.testEntity }
      }
    )
  } catch (error) {
    if (isCurrent()) host.fail('Could not open Particle Studio', error)
  }
}

const isParticle = ({ fileType }: { fileType?: string | null }) =>
  supportsParticlePreviewType(fileType)

export const particleFileOpeners: readonly FileOpenerDefinition[] = [
  {
    id: 'particle-preview',
    editorKinds: ['particle-preview'],
    actionId: 'explorer.particlePreview',
    label: 'Particle Preview',
    icon: 'i-lucide-sparkles',
    supports: isParticle,
    sourceAction: {
      id: 'preview.viewParticle',
      title: 'Preview',
      category: 'Particle Studio',
      keywords: ['particle', 'preview']
    },
    open: (request, host) => openParticlePreview(host, request)
  },
  {
    id: 'particle-edit',
    editorKinds: ['particle-edit'],
    actionId: 'explorer.particleEditor',
    label: 'Particle Studio',
    icon: 'i-lucide-sparkles',
    supports: isParticle,
    opensByDefault: isParticle,
    sourceAction: {
      id: 'particle.edit',
      title: 'Edit Particle',
      category: 'Particle Studio',
      keywords: ['particle', 'edit', 'visual']
    },
    open: (request, host) => openParticleEdit(host, request)
  }
]
