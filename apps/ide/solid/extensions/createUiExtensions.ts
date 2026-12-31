import { createUiExtensionHost } from '@salplabs/ide-extension-api'
import { browserStorage } from '../../app/utils/persistentStorage'
import { registerSidebarPane, type SidebarPaneId } from '../../app/utils/sidebarPanes'
import { bundledUiExtensions } from '../../app/extensions/bundledUi'

/** Each application owns its extension registrations and scoped storage. */
export function createUiExtensions() {
  const host = createUiExtensionHost({
    storage: browserStorage(),
    registerSidebar: sidebar =>
      registerSidebarPane({
        id: sidebar.id as SidebarPaneId,
        label: sidebar.title,
        icon: sidebar.icon,
        mobile: sidebar.mobile,
        defaultRegion: sidebar.defaultSide
      })
  })
  for (const { manifest, activate } of bundledUiExtensions) {
    host.install(manifest, activate)
    void host.enable(manifest.id)
  }
  return host
}
