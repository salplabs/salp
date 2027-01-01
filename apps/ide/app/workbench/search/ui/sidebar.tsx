import { definePanel } from '~/shell/sidebar/ui/definePanel'
import { createSearch } from '../search'

export const searchPanel = definePanel({
  id: 'search',
  label: 'Search',
  icon: 'i-lucide-search',

  load: () => import('./SearchPanel').then(m => m.SearchPanel),
  create: ({ sidebar, toast, ownerRevision }) =>
    createSearch({ host: sidebar.search, toast, ownerRevision }),
  render: (View, model) => <View search={model()} />
})
