import { normalizeProjectPath, validateMcstructurePath } from '@salplabs/ide-runtime/browser'
import type {
  FileOpenerDefinition,
  FileOpenerHost,
  FileOpenRequest,
  FileOpenTarget
} from '~/files/fileOpeners'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import { isConfiguredBehaviorPackPath } from '~/workbench/creation/structurePaths'

import { createStructureTab, reuseStructureTab } from './structureContracts'

const UNAVAILABLE = 'Structure editor unavailable'
const MCSTRUCTURE = /\.mcstructure$/i

export const isJigsaw = ({ path, fileType }: FileOpenTarget) =>
  fileType === 'jigsawStructure' ||
  fileType === 'structureSet' ||
  /(?:^|\/)worldgen\/(?:structures|structure_sets)\/.*\.jsonc?$/i.test(path)

function supportsStructure(target: FileOpenTarget) {
  return (
    MCSTRUCTURE.test(target.path) ||
    (isConfiguredBehaviorPackPath(target.path, target.behaviorPackRoot) && isJigsaw(target))
  )
}

function openStructure(
  host: FileOpenerHost,
  request: FileOpenRequest,
  mode: 'preview' | 'edit'
): void {
  const structurePackRoot = host.structureRoot(request.path)
  const root = structurePackRoot ? normalizeProjectPath(structurePackRoot) : undefined
  if (!root) {
    host.warn(
      UNAVAILABLE,
      'Only structures inside the configured behavior pack may be opened here.'
    )
    return
  }
  const candidate = normalizeDocumentPath(request.path)
  const lower = candidate.toLowerCase()
  const worldgenPrefix = `${root}/worldgen/`.toLowerCase()
  const jigsawDefinition =
    (lower.startsWith(`${worldgenPrefix}structures/`) ||
      lower.startsWith(`${worldgenPrefix}structure_sets/`)) &&
    /\.jsonc?$/i.test(candidate)
  let path: string
  try {
    path = jigsawDefinition
      ? candidate
      : validateMcstructurePath(candidate, { behaviorPackRoot: root })
  } catch {
    host.warn(
      UNAVAILABLE,
      'Only .mcstructure files and indexed jigsaw definitions inside the configured behavior pack may be opened here.'
    )
    return
  }
  if (!(request.isCurrent?.() ?? true)) return
  host.showEditor()
  host.placeEditor({ beside: request.beside })
  const input = {
    path,
    mode: jigsawDefinition ? ('preview' as const) : mode,
    preview: request.intent === 'default' ? (request.preview ?? false) : mode !== 'edit'
  }
  host.documents.openEditorTab(createStructureTab(input), tab => reuseStructureTab(tab, input))
}

export const structureFileOpeners: readonly FileOpenerDefinition[] = [
  {
    id: 'structure-preview',
    matchesView: tab => tab.kind === 'structure' && tab.mode === 'preview',
    actionId: 'explorer.structurePreview',
    label: 'Structure Preview',
    icon: 'i-lucide-box',
    supports: supportsStructure,
    open: (request, host) => openStructure(host, request, 'preview')
  },
  {
    id: 'structure-edit',
    matchesView: tab => tab.kind === 'structure' && tab.mode === 'edit',
    actionId: 'explorer.structureEditor',
    label: 'Edit Structure',
    icon: 'i-lucide-hammer',
    supports: ({ path }) => MCSTRUCTURE.test(path),
    open: (request, host) => openStructure(host, request, 'edit')
  }
]
