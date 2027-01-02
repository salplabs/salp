import { definePanel } from '~/shell/sidebar/ui/definePanel'
import { createExtensions } from '../extensions'

export const extensionsPanel = definePanel({
  id: 'extensions',
  label: 'Extensions',
  icon: 'i-lucide-puzzle',
  keybind: { key: 'x', primary: true, shift: true },
  load: () => import('./ExtensionsPanel').then(m => m.ExtensionsPanel),
  create: ({ sidebar, toast, ownerRevision, uiErrors, visible }) =>
    createExtensions({
      host: sidebar.extensions,
      toast,
      ownerRevision,
      uiErrors,
      visible: () => visible().includes('extensions')
    }),
  render: (View, model) => <View extensions={model()} />
})
