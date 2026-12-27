import { lazy, Loading } from 'solid-js'
import { useCommands, useResources, useSettings, useSidebars } from '@salpland/ide-extension-api'

const VanillaExplorer = lazy(() => import('./VanillaExplorer'))

export function activate() {
  const sidebars = useSidebars()
  const resources = useResources()
  const settings = useSettings()
  sidebars.register({
    id: 'explorer',
    title: 'Vanilla packs',
    icon: 'i-mdi-minecraft',
    mobile: true,
    render: () => (
      <Loading>
        <VanillaExplorer resources={resources} settings={settings} />
      </Loading>
    )
  })
  useCommands().register({
    id: 'view',
    title: 'View vanilla packs',
    icon: 'i-mdi-minecraft',
    run: () => {
      sidebars.show('explorer')
    }
  })
}
