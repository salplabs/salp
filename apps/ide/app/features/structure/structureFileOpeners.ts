import { normalizeProjectPath, validateMcstructurePath } from '@salpland/ide-runtime/browser'
import type {
  FileOpenerDefinition,
  FileOpenerHost,
  FileOpenRequest,
  FileOpenTarget
} from '~/shared/fileOpeners'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import { isConfiguredBehaviorPackPath } from '~/utils/structurePaths'

import { createStructureTab, reuseStructureTab } from './structureContracts'

const UNAVAILABLE = 'Structure editor unavailable'
const MCSTRUCTURE = /\.mcstructure$/i

function supportsStructure({ path, fileType, behaviorPackRoot = 'BP' }: FileOpenTarget) {
  return (
    MCSTRUCTURE.test(path) ||
    (isConfiguredBehaviorPackPath(path, behaviorPackRoot) &&
      (fileType === 'jigsawStructure' ||
        fileType === 'structureSet' ||
        /(?:^|\/)worldgen\/(?:structures|structure_sets)\/.*\.jsonc?$/i.test(path)))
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
    editorKinds: ['structure'],
    matchesView: tab => tab.kind === 'structure' && tab.mode === 'preview',
    actionId: 'explorer.structurePreview',
    label: 'Structure Preview',
    icon: 'i-lucide-box',
    supports: supportsStructure,
    // Jigsaw definitions are spread over many files; the jigsaw editor is
    // the easiest way in. Text stays one "Open With" (or "Edit as JSON") away.
    opensByDefault: target => !MCSTRUCTURE.test(target.path) && supportsStructure(target),
    open: (request, host) => openStructure(host, request, 'preview')
  },
  {
    id: 'structure-edit',
    editorKinds: ['structure'],
    matchesView: tab => tab.kind === 'structure' && tab.mode === 'edit',
    actionId: 'explorer.structureEditor',
    label: 'Edit Structure',
    icon: 'i-lucide-hammer',
    supports: ({ path }) => MCSTRUCTURE.test(path),
    opensByDefault: ({ path }) => MCSTRUCTURE.test(path),
    open: (request, host) => openStructure(host, request, 'edit')
  }
]
