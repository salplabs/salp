import { lazy } from 'solid-js'
import { defineEditor } from '~/workbench/editor/defineEditor'
import { extensionSessionDefinition } from '../uiExtensionTabs'
import { documentParts } from '~/workbench/studio/ui/documentEditor'

const ExtensionTab = lazy(() => import('./ExtensionTab').then(m => ({ default: m.ExtensionTab })))

export const extensionEditor = defineEditor({
  paneLifetime: 'shared',
  kind: 'extension-view',
  tab: {
    icon: tab => tab.contribution.icon,
    titlePrefix: tab => tab.contribution.title,
    reloadable: tab => tab.contribution.reloadable === true,
    keepsFile: false,
    view: ['contributionId']
  },
  parts: documentParts(extensionSessionDefinition, {
    component: ExtensionTab,
    props: ({ tab }) => ({
      path: tab.path,
      extensionId: tab.contribution.extensionId,
      render: tab.contribution.render
    })
  })
})
