import type { ExtensionTabHost, TabContribution } from '@salplabs/ide-extension-api'
import type { IdeDocuments } from '~/composables/useIdeDocuments'
import { emptyActionAdapter } from '~/workbench/editor/editorActionAdapters'
import { markGroupsRequiresEditorFocus } from '~/workbench/editor/localActionSources'
import type { EditorActionAdapter } from '~/workbench/editor/editorDefinitions'
import type { EditorPaneDefinition } from '~/workbench/editor/editorRegistry'
import { createTabId, titleFromPath, type IdeTabBase } from '~/workbench/editor/ideTabs'

interface UiExtensionTab extends IdeTabBase {
  kind: 'extension-view'
  path: string
  contribution: TabContribution
}
declare module '~/workbench/editor/ideTabs' {
  interface ContributedEditorTabs {
    'extension-view': UiExtensionTab
  }
}

export const extensionTabDefinition: EditorPaneDefinition = {
  type: 'extension-view',
  createViewState: () => ({}),
  createSession: () => ({ resources: [] }),
  actionAdapter: {
    ...(emptyActionAdapter as EditorActionAdapter<unknown>),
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
  },
  getProps: ({ tab }) =>
    tab.kind === 'extension-view' ? { path: tab.path, render: tab.contribution.render } : {}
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
          presentation: { icon: contribution.icon, titlePrefix: contribution.title },
          lifecycle: {
            editable: false,
            retainsSource: false,
            reloadable: contribution.reloadable,
            identity: tab =>
              tab.kind === 'extension-view' ? `${tab.contribution.id}:${tab.path}` : ''
          },
          preview: false,
          contribution
        },
        undefined,
        { preserveViewIdentity: true }
      )
      return true
    },
    close(id) {
      for (const tab of documents.groupStore.listTabs()) {
        if (tab.kind === 'extension-view' && tab.contribution.id === id) {
          documents.closeTab(tab.id)
          documents.tabHost.release(tab.id)
        }
      }
    }
  }
}
