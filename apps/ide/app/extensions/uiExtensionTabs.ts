import type { ExtensionTabHost, TabContribution } from '@salplabs/ide-extension-api'
import type { IdeDocuments } from '~/files/useIdeDocuments'
import { emptyActionAdapter } from '~/workbench/editor/editorActionAdapters'
import { markGroupsRequiresEditorFocus } from '~/workbench/editor/localActionSources'
import type { SessionDefinition } from '~/workbench/editor/editorDefinitions'
import { createTabId, titleFromPath, type IdeTabBase } from '~/workbench/editor/ideTabs'

interface UiExtensionTab extends IdeTabBase {
  kind: 'extension-view'
  path: string
  contributionId: string
  contribution: TabContribution
}
declare module '~/workbench/editor/ideTabs' {
  interface ContributedEditorTabs {
    'extension-view': UiExtensionTab
  }
}

export const extensionSessionDefinition: SessionDefinition<UiExtensionTab> = {
  kind: 'extension-view',
  createViewState: () => ({}),
  createSession: () => ({ resources: [] }),
  actionAdapter: {
    ...emptyActionAdapter,
    createGroups: ({ session, onReloadPreview }) => {
      const tab = session.tab
      if (tab.kind !== 'extension-view' || !tab.contribution.reloadable) return []
      return markGroupsRequiresEditorFocus([
        {
          id: `${tab.contribution.id}.view`,
          displayMode: 'expanded',
          actions: [
            {
              id: `${tab.contribution.id}.reload`,
              title: 'Reload',
              icon: 'i-lucide-refresh-cw',
              run: onReloadPreview
            }
          ]
        }
      ])
    }
  }
}

export function createExtensionTabs(
  documents: Pick<IdeDocuments, 'openEditorTab' | 'groupStore' | 'closeTab' | 'tabHost'>,
  hasProject: () => boolean
): ExtensionTabHost {
  return {
    open(contribution, path) {
      if (
        !hasProject() ||
        !path ||
        path.includes('\\') ||
        path.split('/').some(part => !part || part === '.' || part === '..') ||
        /^[a-z]:/i.test(path)
      )
        return false
      documents.openEditorTab<UiExtensionTab>(
        {
          kind: 'extension-view',
          id: createTabId(),
          path,
          title: `${contribution.title} · ${titleFromPath(path)}`,
          preview: false,
          contributionId: contribution.id,
          contribution
        },
        undefined,
        { preserveViewIdentity: true }
      )
      return true
    },
    close(id) {
      for (const tab of documents.groupStore.listTabs()) {
        if (tab.kind === 'extension-view' && tab.contributionId === id) {
          documents.closeTab(tab.id)
          documents.tabHost.release(tab.id)
        }
      }
    }
  }
}
