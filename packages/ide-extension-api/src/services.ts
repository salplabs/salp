import type { UiExtensionActivate, UiExtensionServices } from './contracts'

let active: UiExtensionServices | undefined

export function activateWithServices(activate: UiExtensionActivate, scope: UiExtensionServices) {
  const previous = active
  active = scope
  try {
    return activate()
  } finally {
    active = previous
  }
}

function services(): UiExtensionServices {
  if (!active)
    throw new Error('Capture UI extension services in activate(), before its first await')
  return active
}

export const useCommands = () => services().commands
export const useSidebars = () => services().sidebars
export const useTabs = () => services().tabs
export const useWindows = () => services().windows
export const useStorage = () => services().storage
export const useResources = () => services().resources
export const useProgress = () => services().progress
export const useSettings = () => services().settings
export const useFeatureGroups = () => services().featureGroups
export const useReferences = () => services().references
export const useFiles = () => services().files
export const useFileActions = () => services().fileActions
export const useFileOpeners = () => services().fileOpeners
export const useDialogs = () => services().dialogs
export const own = (dispose: Parameters<UiExtensionServices['own']>[0]) => services().own(dispose)
// Internal test access for exercising the host's lifetime across all services.
export const currentServices = services
