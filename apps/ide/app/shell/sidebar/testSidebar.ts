import { createSidebar } from '~/session/sidebar'
import type { IdeDocuments } from '~/files/useIdeDocuments'
import { createProjectLifetime } from '~/project/projectOperation'
import type { ProjectSelection } from '~/project/projectOperation'
import { useSidebarRequests } from './useSidebarRequests'

export function testSidebar(
  documents: IdeDocuments,
  workspace: ProjectSelection,
  projectSearch = {}
) {
  const revision = () => 0
  return createSidebar({
    project: { documents, workspace, lifetime: createProjectLifetime(workspace, documents) },
    requests: useSidebarRequests(() => {}),
    status: { activeFilePath: () => null, explorerRevision: revision },
    languageService: { indexReady: () => false, indexRevision: revision, builtRevision: revision },
    previewServices: { requestUnusedFiles: async () => [] },
    projectFiles: { revision, listShown: () => ['config.json'] },
    projectSearch,
    projectExport: {},
    layout: {},
    panelLayout: {},
    config: {
      packRoots: () => ({}),
      resolveProjectFileIcon: () => ({ icon: 'i-lucide-file-json' })
    },
    worldRoots: () => [],
    problems: () => new Map(),
    git: { gitStatus: () => null },
    fileOpeners: {},
    fileIntake: {},
    files: {},
    creation: { texture: {}, structure: {}, jigsaw: {}, world: {} }
  } as never)
}
