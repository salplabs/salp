import { createUiExtensionHost, type UiExtensionAssets } from '@salplabs/ide-extension-api'
import type { IconRegistry } from '@salplabs/ui'
import { browserStorage } from '~/shared/persistentStorage'
import { registerSidebarPane, type SidebarPaneId } from '~/shell/sidebar/sidebarPanes'

/** Each application owns its extension registrations and scoped storage. */
export function createUiExtensions(icons: Pick<IconRegistry, 'register'>) {
  return createUiExtensionHost({
    storage: browserStorage(),
    mountAssets: (id, assets) => mountAssets(icons, id, assets),
    registerSidebar: sidebar =>
      registerSidebarPane({
        id: sidebar.id as SidebarPaneId,
        label: sidebar.title,
        icon: sidebar.icon,
        mobile: sidebar.mobile,
        defaultRegion: sidebar.defaultSide
      })
  })
}

function mountAssets(icons: Pick<IconRegistry, 'register'>, id: string, assets: UiExtensionAssets) {
  const collections = new Map<string, UiExtensionAssets['icons']>()
  for (const [name, icon] of Object.entries(assets.icons)) {
    const [, prefix, key] = /^i-(lucide|mdi|simple-icons)-(.+)$/.exec(name) ?? []
    if (!prefix || !key) throw new Error(`Invalid icon name: ${name}`)
    collections.set(prefix, { ...collections.get(prefix), [key]: icon })
  }
  const unregister = [...collections].map(([prefix, entries]) =>
    icons.register({ prefix, icons: entries })
  )
  const styles = document.createElement('style')
  styles.dataset.extensionStyles = id
  styles.textContent = assets.styles
  document.head.append(styles)
  return () => {
    styles.remove()
    for (const remove of unregister) remove()
  }
}
