import { createSidebar } from '~/session/sidebar'
import type { WorkspaceDocuments } from '~/files/useWorkspaceDocuments'
import { createProjectLifetime } from '~/project/projectOperation'
import type { ProjectSelection } from '~/project/projectOperation'
import { useSidebarRequests } from './useSidebarRequests'

export function testSidebar(
  documents: WorkspaceDocuments,
  workspace: ProjectSelection,
  projectSearch = {}
) {
  const revision = () => 0
  const hosts = [
    {
      documents,
      workspace,
      lifetime: createProjectLifetime(workspace, documents),
      config: {
        packRoots: () => ({}),
        resolveProjectFileIcon: () => ({ icon: 'i-lucide-file-json' })
      }
    },
    {
      requests: useSidebarRequests(() => {}),
      panels: { isPaneVisible: () => false },
      panelLayout: {},
      sidebarLayout: {}
    },
    {
      previewServices: { unusedRevision: revision, requestUnusedFiles: async () => [] },
      projectFiles: { revision, listShown: () => ['config.json'] },
      status: { activeFilePath: () => null, explorerRevision: revision },
      git: { gitStatus: () => null },
      projectSearch,
      projectDocuments: { closing: {} },
      mutations: {},
      fileOpeners: {},
      fileIntake: {},
      editor: () => null,
      files: {}
    },
    {
      projectExport: {},
      worldRoots: () => [],
      problems: () => new Map(),
      creation: { texture: {}, structure: {}, jigsaw: {}, world: {} }
    }
  ] as unknown as Parameters<typeof createSidebar>
  return createSidebar(...hosts)
}
