import type { PanelProject } from '~/shell/sidebar/sidebarHost'
import type { ExtensionHost } from './useIdeExtensions'
import type { SourceControlHost } from '~/workbench/sourceControl/sourceControlHost'

export type ExtensionsHost = PanelProject &
  Pick<SourceControlHost, 'withDirtyGuard'> & {
    readonly extensionHost: ExtensionHost | null
  }
