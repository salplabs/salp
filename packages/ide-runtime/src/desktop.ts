/**
 * Desktop/Tauri host entry: one typed service transport over `salp_dispatch`,
 * plus shell-only helpers that remain outside the service result.
 */
export {
  createDesktopServiceClient,
  createTauriServiceTransport,
  tauriServiceRequest
} from './tauriServiceTransport'
export {
  createServiceClient,
  type ServiceClient,
  type ServiceTransport,
  type ResponseFor
} from './serviceClient'
export {
  PROTOCOL_VERSION,
  NATIVE_MENU_ACTION_EVENT,
  NATIVE_CLOSE_REQUESTED_EVENT,
  type Request,
  type Response
} from '@salplabs/protocol'

export { createNativeGit } from './nativeGit'
export { takeStartupCatalog } from './nativeStartup'

/** Shell-only desktop APIs (menu/close/terminal/reveal) — not service domain wrappers. */
export {
  pickNativeProjectDirectory,
  pickNativeMinecraftDirectory,
  pickNativeProjectLibraryDirectory,
  scaffoldNativeLibraryProject,
  scaffoldNativeProject,
  openNativeProjectSession,
  openNativeTerminalSession,
  createNativeFileSystem,
  revealNativePath,
  revealNativeProjectPath,
  loadNativeRecentProjects,
  saveNativeRecentProject,
  removeNativeRecentProject,
  loadNativeProjectLibraries,
  saveNativeProjectLibrary,
  removeNativeProjectLibrary,
  loadNativeProjectFavorites,
  saveNativeProjectFavorite,
  discoverNativeProjectFiles,
  loadTauriCapabilities,
  loadScaffoldCatalog,
  type NativeProjectLibrary
} from './tauriAdapter'

export {
  listNativeWorlds,
  listConfiguredWorlds,
  listNativeMinecraftWorlds,
  deleteConfiguredWorld,
  deleteInstalledWorld,
  planNativeWorldSync,
  executeNativeWorldSync,
  listMinecraftInstalls,
  readMachineSettings,
  writeMachineSettings,
  loadNativeWorldIcon,
  DEFAULT_WORLD_DIRECTORY,
  DEFAULT_WORLD_GLOB,
  configuredWorldDirectories,
  worldDirectoryFromConfigValue,
  type PlanWorldSyncOptions
} from './worldSync'

export { nativeBdsServer, type NativeBdsServer } from './bdsServer'

export { ensureNativeProtocol } from './nativeProtocol'
export {
  updateNativeMenu,
  setNativeCloseReady,
  setNativeWindowVisible,
  resolveNativeClose,
  checkNativeUpdate,
  checkNativeVersion,
  downloadNativeUpdate,
  installNativeUpdate
} from './nativeControls'

export {
  listenNativeFileOpen,
  pickNativeFiles,
  pickNativeImportDirectory,
  readNativeOpenedFile,
  releaseNativeOpenedFile,
  writeNativeOpenedFile,
  NATIVE_FILE_OPEN_EVENT,
  type NativeOpenedFile
} from './nativeFileOpen'
export {
  startDeviceLink,
  stopDeviceLink,
  deviceLinkStatus,
  publishToDevices,
  reportDeviceBuild,
  failDeviceRequest,
  listenDeviceRequests,
  startLiveReload,
  stopLiveReload,
  minecraftSetup,
  liveReloadStatus,
  listenLiveReload,
  setLiveReloadPolicy,
  reloadMinecraft,
  leaveMinecraftWorld,
  unlockMinecraft
} from './nativeDevice'
