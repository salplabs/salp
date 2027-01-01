import { definePanel } from '~/shell/sidebar/ui/definePanel'
import { createSourceControl } from '../sourceControl'

export const sourceControlPanel = definePanel({
  id: 'sourceControl',
  label: 'Source Control',
  icon: 'i-lucide-git-branch',
  mobile: false,
  keybind: { key: 'g', primary: true, shift: true },
  badge({ gitStatus }) {
    const git = gitStatus()
    return git?.supported ? git.entries.length : 0
  },
  load: () => import('./SourceControlPanel').then(m => m.SourceControlPanel),
  create: ({ sidebar, toast, ownerRevision }) =>
    createSourceControl({ host: sidebar.sourceControl, toast, ownerRevision }),
  render: (View, model) => <View scm={model()} />
})
