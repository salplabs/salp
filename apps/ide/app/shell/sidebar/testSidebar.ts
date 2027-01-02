import { createSidebar } from '~/session/sidebar'
import type { WorkspaceDocuments } from '~/files/useWorkspaceDocuments'
import { createProjectLifetime } from '~/project/projectOperation'
import type { ProjectSelection } from '~/project/projectOperation'
import { useSidebarRequests } from './useSidebarRequests'

export function testSidebar(
  documents: WorkspaceDocuments,
  workspace: ProjectSelection,
  projectSearch = {},
  revision = () => 0
) {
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
      projectFiles: { revision, revisionNow: revision, listShown: () => ['config.json'] },
      projectDocuments: { closing: {} },
      mutations: {},
      fileOpeners: {},
      files: {}
    },
    {
      activeFilePath: () => null,
      git: { gitStatus: () => null },
      projectSearch,
      fileIntake: {},
      revealPath: async () => {},
      projectExport: {},
      extensions: {},
      worldRoots: () => [],
      problems: () => new Map(),
      creation: { texture: {}, structure: {}, jigsaw: {}, world: {} }
    }
  ] as unknown as Parameters<typeof createSidebar>
  return createSidebar(...hosts)
}
