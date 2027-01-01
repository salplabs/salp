/**
 * New Project: the storage places, validation and scaffold options the New
 * project window offers. Project types, pack shapes, experiments, starter
 * files, versions and reserved namespaces come from the Rust scaffold catalog.
 */
import { isWindowsDeviceName } from '@salplabs/ide-runtime/browser/shell'
import type {
  LinkedLibraryEntry,
  ProjectCatalogEntry,
  ProjectHubCapabilities,
  ScaffoldCatalog,
  ScaffoldOptions,
  ScaffoldProjectType
} from '@salplabs/ide-runtime/protocol'
import { browserStorage } from '~/shared/persistentStorage'
import type { LibraryCreateDestination } from './libraryTypes'
import { isUserVisibleLocation } from './libraryCatalog'

/** Everything the window lets the person choose. */
export type NewProjectValues = {
  name: string
  type: string
  namespace: string
  author: string
  description: string
  targetVersion: string
  experiments: string[]
  files: string[]
  icon: { name: string; bytes: Uint8Array } | null
  addManifestMetadata: boolean
  bdsProject: boolean
}

export function newProjectValues(catalog: ScaffoldCatalog | null, author = ''): NewProjectValues {
  return {
    name: '',
    type: catalog?.projectTypes[0]?.id ?? '',
    namespace: '',
    author,
    description: '',
    targetVersion: catalog?.currentStable ?? '',
    experiments: [],
    files: [],
    icon: null,
    addManifestMetadata: false,
    bdsProject: false
  }
}

/** Fill what needs the catalog into a draft made before it loaded, keeping the person's edits. */
export function withCatalogDefaults(
  values: NewProjectValues,
  catalog: ScaffoldCatalog
): NewProjectValues {
  const type = catalog.projectTypes.some(entry => entry.id === values.type)
    ? values.type
    : (catalog.projectTypes[0]?.id ?? '')
  const targetVersion = catalog.targetVersions.includes(values.targetVersion)
    ? values.targetVersion
    : catalog.currentStable
  return type === values.type && targetVersion === values.targetVersion
    ? values
    : { ...values, type, targetVersion }
}

/**
 * "My Add-on!" → `my_add_on`, exactly like Rust's `sanitize_namespace`:
 * accents fold to their letter (NFKD, then U+0300–U+036F dropped) and a
 * leading digit gets an `addon_` prefix. Empty while the name is.
 */
export function projectNamespace(name: string): string {
  if (!name.trim()) return ''
  const namespace = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  if (!namespace) return 'addon'
  return /^[0-9]/.test(namespace) ? `addon_${namespace}` : namespace
}

/**
 * Why a project folder name cannot be used, or null. `taken` holds the names
 * already used where the project will be stored; file systems that ignore
 * case would merge `Pack` and `pack`, so the check does too.
 */
export function projectNameError(name: string, taken: readonly string[]): string | null {
  const value = name.trim()
  if (!value) return 'Enter a project name.'
  if (value === '.' || value === '..' || /[\\/<>:"|?*\u0000-\u001f\u007f-\u009f]/.test(value))
    return 'Use one folder name without slashes or the characters < > : " | ? *.'
  // Surrounding spaces are trimmed; a trailing dot would be dropped by Windows.
  if (value.endsWith('.')) return 'A folder name cannot end with a dot.'
  if (isWindowsDeviceName(value)) return `"${value}" is reserved by Windows. Choose another name.`
  const key = value.toLocaleLowerCase()
  if (taken.some(other => other.trim().toLocaleLowerCase() === key))
    return 'A project with this name already exists here.'
  return null
}

/** Names already used in the place a new project would be stored; a picked folder is checked by the picker. */
export function takenProjectNames(
  projects: readonly Pick<ProjectCatalogEntry, 'name' | 'origin' | 'libraryId'>[],
  destination: Pick<ProjectDestinationOption, 'value' | 'libraryId'> | null
): string[] {
  if (!destination || destination.value === 'native') return []
  return projects
    .filter(project =>
      destination.value === 'library'
        ? project.libraryId === destination.libraryId
        : project.origin === 'opfs' && !project.libraryId
    )
    .map(project => project.name)
}

export function namespaceError(namespace: string, reserved: readonly string[]): string | null {
  if (!namespace) return null
  if (reserved.includes(namespace))
    return `"${namespace}" is reserved by Minecraft. Choose your own namespace.`
  return /^[a-z][a-z0-9_]*$/.test(namespace)
    ? null
    : 'Use lowercase letters, numbers and _ starting with a letter.'
}

function projectType(
  catalog: ScaffoldCatalog,
  values: Pick<NewProjectValues, 'type'>
): ScaffoldProjectType | null {
  return (
    catalog.projectTypes.find(type => type.id === values.type) ?? catalog.projectTypes[0] ?? null
  )
}

/** Starter files offered for the chosen packs and experiments. */
export function availableStarterFiles(
  catalog: ScaffoldCatalog,
  values: Pick<NewProjectValues, 'type' | 'experiments'>
) {
  const packs = new Set(projectType(catalog, values)?.packTypes ?? [])
  const experiments = new Set(values.experiments)
  return catalog.individualFiles.filter(
    file =>
      packs.has(file.packType) && file.experimentalGameplay.every(flag => experiments.has(flag))
  )
}

const PREFERENCES_KEY = 'salp.newProject.preferences'

type NewProjectPreferences = {
  author?: string
  destination?: LibraryCreateDestination
  libraryId?: string
}

const DESTINATIONS: readonly LibraryCreateDestination[] = ['opfs', 'native', 'library']

/** Saved choices from the last project, dropping anything malformed or stale in storage. */
export function readNewProjectPreferences(
  storage: Pick<Storage, 'getItem'> | null = browserStorage()
): NewProjectPreferences {
  let saved: unknown
  try {
    saved = JSON.parse(storage?.getItem(PREFERENCES_KEY) ?? '{}')
  } catch {
    return {}
  }
  if (!saved || typeof saved !== 'object') return {}
  const value = saved as Record<string, unknown>
  const preferences: NewProjectPreferences = {}
  if (typeof value.author === 'string' && value.author.length <= 200)
    preferences.author = value.author
  if (DESTINATIONS.includes(value.destination as LibraryCreateDestination))
    preferences.destination = value.destination as LibraryCreateDestination
  if (preferences.destination === 'library' && typeof value.libraryId === 'string')
    preferences.libraryId = value.libraryId
  return preferences
}

export function writeNewProjectPreferences(preferences: NewProjectPreferences) {
  try {
    globalThis.localStorage?.setItem(PREFERENCES_KEY, JSON.stringify(preferences))
  } catch {
    // A per-device convenience only.
  }
}

type ProjectDestinationOption = {
  value: LibraryCreateDestination
  libraryId?: string
  label: string
  description: string
  icon: string
}

export function projectDestinationOptions(
  hub: ProjectHubCapabilities,
  libraries: LinkedLibraryEntry[]
): ProjectDestinationOption[] {
  const list: ProjectDestinationOption[] = []
  if (hub.canUseNative)
    list.push({
      value: 'native',
      label: 'Choose a folder',
      description: 'Pick any folder on this computer.',
      icon: 'i-lucide-folder-open'
    })
  else if (hub.canCreateOpfs)
    list.push({
      value: 'opfs',
      label: 'Salp workspace',
      description: 'Stored on this device and opens instantly.',
      icon: 'i-lucide-hard-drive'
    })
  if (hub.canLinkLibrary)
    for (const library of libraries)
      list.push({
        value: 'library',
        libraryId: library.id,
        label: library.name,
        description: isUserVisibleLocation(library.locationKey)
          ? library.locationKey
          : 'Linked project folder',
        icon: 'i-lucide-library'
      })
  return list
}

export function destinationKey(option: Pick<ProjectDestinationOption, 'value' | 'libraryId'>) {
  return `${option.value}:${option.libraryId ?? ''}`
}

/** The PNG signature; the scaffold rejects any other icon. */
export function isPng(bytes: Uint8Array): boolean {
  return [137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte)
}

/**
 * The scaffold the hub creates from the window's values, or null while the
 * catalog has no target version to create for.
 */
export function projectScaffold(
  catalog: ScaffoldCatalog,
  values: NewProjectValues
): ScaffoldOptions | null {
  const targetVersion = catalog.targetVersions.includes(values.targetVersion)
    ? values.targetVersion
    : catalog.currentStable
  const type = projectType(catalog, values)
  if (!targetVersion || !type) return null
  const available = new Set(catalog.packTypes.map(pack => pack.id))
  const packTypes = type.packTypes.filter(pack => available.has(pack))
  const experiments = new Set(values.experiments)
  const pair = packTypes.includes('behaviorPack') && packTypes.includes('resourcePack')
  const offered = new Set(availableStarterFiles(catalog, values).map(file => file.id))
  let icon: ScaffoldOptions['icon']
  if (values.icon) {
    let binary = ''
    for (const byte of values.icon.bytes) binary += String.fromCharCode(byte)
    icon = { name: values.icon.name, mime: 'image/png', base64: btoa(binary) }
  }
  return {
    name: values.name.trim(),
    packTypes,
    behaviorPackDependsOnResourcePack: pair,
    resourcePackDependsOnBehaviorPack: false,
    description: values.description,
    author: values.author,
    namespace: values.namespace.trim() || projectNamespace(values.name) || undefined,
    targetVersion,
    experimentalGameplay: Object.fromEntries(
      catalog.experimentalGameplay.map(flag => [flag.id, experiments.has(flag.id)])
    ),
    individualFiles: values.files.filter(id => offered.has(id)).map(id => ({ id, values: {} })),
    icon,
    addManifestMetadata: values.addManifestMetadata,
    bdsProject: values.bdsProject
  }
}
