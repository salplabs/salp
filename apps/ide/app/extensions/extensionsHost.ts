import type { PanelProject } from '~/shell/sidebar/sidebarHost'
import type { SourceControlHost } from '~/workbench/sourceControl/sourceControlHost'
import type { ExtensionPrompts } from './extensionPrompts'
import type { InstalledExtensions } from './installedExtensions'

export type ExtensionsHost = PanelProject &
  Pick<SourceControlHost, 'withDirtyGuard'> & {
    readonly installed: InstalledExtensions
    readonly prompts: ExtensionPrompts
  }
