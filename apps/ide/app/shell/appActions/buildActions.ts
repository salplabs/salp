import {
  offeredProfiles,
  profileDescription,
  profileExports,
  profileIcon
} from '~/shared/buildProfiles'
import type { IdeAction, IdeActionEntry } from '~/utils/actions'
import {
  worldArchiveMenuAction,
  type TemplateExportTarget,
  type WorldDiscoveryStatus
} from '~/utils/templateExport'
import type { Accessor } from '@solidjs/signals'
import type { useProjectWorkspace } from '../../project/useProjectWorkspace'
import { inProject } from './activeEditor'
import { currentProfile as profileOf, type BuildProfileOptions } from './buildProfile'

export const PACK_ARCHIVE_FORMATS = ['mcpack', 'mcaddon', 'mcworld', 'mctemplate'] as const
export type PackArchiveFormat = (typeof PACK_ARCHIVE_FORMATS)[number]

export interface BuildActionOptions extends BuildProfileOptions {
  workspace: Pick<ReturnType<typeof useProjectWorkspace>, 'project'>
  openConsole: () => void
  build: { runBuild: () => void | Promise<void>; rebuild: () => void | Promise<void> }
  /** Project lint commands; omitted by hosts without a lint service. */
  lint?: {
    run: () => void | Promise<void>
    fixAll: () => void | Promise<void>
    /** What CI runs, on this computer; only for hosts that can write the exports. */
    runCi?: () => void | Promise<void>
  }
  exportPackAction: (format: PackArchiveFormat) => Promise<void>
  /** Export what the live session builds, on its profile's channel. */
  developmentExportAction?: () => Promise<void>
  /** Open the Export window: formats, packs, worlds and channel. */
  openExportDialog?: () => void
  /** Offer the development build to devices on this network; desktop only. */
  sendToDeviceAction?: () => void
  /** Whether the open project can be sent: a folder opened in the desktop app. */
  sendToDeviceAvailable?: Accessor<boolean>
  /** Make every export a profile lists; offered for profiles listing several. */
  exportProfileAction?: (profile: string) => Promise<void>
  /** Whether Build downloads an export instead of building into a target. */
  buildDownloads?: Accessor<boolean>
  templateWorlds: Accessor<TemplateExportTarget[]>
  /** Discovery state shown on the world formats while `templateWorlds` is empty. */
  worldDiscovery?: Accessor<WorldDiscoveryStatus>
  exportTemplateAction: (target: TemplateExportTarget) => Promise<void>
  exportWorldAction: (target: TemplateExportTarget) => Promise<void>
}

const whileProjectOpen = (entries: IdeActionEntry[]): IdeActionEntry[] =>
  entries.map(entry => {
    if ('type' in entry) return entry
    const when = entry.when
    return { ...entry, when: ctx => ctx.hasProject && (when?.(ctx) ?? true) }
  })

/** Building, checking and exporting the project. */
export function buildActions(options: BuildActionOptions): IdeAction[] {
  const {
    workspace,
    openConsole,
    build,
    lint,
    exportPackAction,
    developmentExportAction,
    openExportDialog,
    sendToDeviceAction,
    sendToDeviceAvailable = () => true,
    profile,
    exportProfileAction,
    buildProfiles = () => [],
    buildDownloads = () => false,
    templateWorlds,
    worldDiscovery = () => 'ready',
    exportTemplateAction,
    exportWorldAction
  } = options
  const currentProfile = () => profileOf(options)
  return [
    {
      id: 'work.build',
      title: 'Build',
      category: 'Build',
      icon: 'i-lucide-hammer',
      menuGroup: 'Build',
      menuSection: 'Build',
      defaultKeybind: { key: 'b', primary: true },
      when: inProject,
      run: () => {
        openConsole()
        void build.runBuild()
      }
    },
    {
      id: 'work.rebuild',
      title: 'Rebuild Project',
      category: 'Build',
      icon: 'i-lucide-refresh-cw',
      menuGroup: 'Build',
      menuSection: 'Build',
      keywords: ['full', 'clean', 'scratch', 'cache', 'extensions'],
      when: inProject,
      run: () => {
        openConsole()
        void build.rebuild()
      }
    },
    // The profile decides where builds go, so the menus lead with it.
    ...(profile
      ? [
          ...offeredProfiles(buildProfiles(), buildDownloads(), profile.current()).map(summary => ({
            id: `work.profile.${summary.name}`,
            title: summary.name,
            description: profileDescription(summary, buildDownloads()),
            category: 'Build',
            icon: `i-lucide-${profileIcon(summary.name)}`,
            menuGroup: 'Build',
            menuSection: 'Profile',
            keywords: ['profile', 'build', 'target', ...summary.targets],
            control: 'toggle' as const,
            pressed: () => profile.current() === summary.name,
            when: inProject,
            run: () => void profile.choose(summary.name)
          })),
          {
            id: 'work.editProfiles',
            title: 'Edit Profiles…',
            category: 'Build',
            icon: 'i-lucide-settings-2',
            menuGroup: 'Build',
            menuSection: 'Profile',
            keywords: ['profile', 'target', 'destination', 'config.json'],
            when: inProject,
            run: () => profile.edit()
          }
        ]
      : []),
    ...(profile && exportProfileAction
      ? [
          {
            id: 'pack.exportCurrent',
            title: () => `Export ${profile.current()}`,
            description: () =>
              currentProfile()
                .exports.map(item => `.${item.format ?? 'mcaddon'}`)
                .join(', '),
            category: 'Build',
            icon: 'i-lucide-package',
            menuGroup: 'Build',
            menuSection: 'Package',
            keywords: ['export', 'mcaddon', 'mcpack', 'profile'],
            defaultKeybind: { key: 'b', primary: true, shift: true },
            when: inProject,
            run: () => void exportProfileAction(profile.current())
          }
        ]
      : []),
    ...(openExportDialog
      ? [
          {
            id: 'pack.exportAs',
            title: 'Export As…',
            category: 'Build',
            icon: 'i-lucide-sliders-horizontal',
            menuGroup: 'Build',
            menuSection: 'Package',
            keywords: ['export', 'format', 'mcworld', 'mctemplate', 'packs', 'channel'],
            surfaces: { command: false },
            when: inProject,
            run: () => openExportDialog()
          }
        ]
      : []),
    ...(lint
      ? [
          {
            id: 'lint.run',
            title: 'Check Project',
            category: 'Build',
            icon: 'i-lucide-list-checks',
            menuGroup: 'Build',
            menuSection: 'Check',
            keywords: ['lint', 'check', 'problems', 'rules'],
            when: inProject,
            run: () => void lint.run()
          },
          ...(lint.runCi
            ? [
                {
                  id: 'lint.runCi',
                  title: 'Run CI Locally',
                  category: 'Build',
                  icon: 'i-lucide-play',
                  menuGroup: 'Build',
                  menuSection: 'Check',
                  keywords: ['ci', 'github', 'actions', 'workflow', 'check', 'export', 'release'],
                  when: () => workspace.project()?.origin === 'native',
                  run: () => void lint.runCi?.()
                }
              ]
            : []),
          {
            id: 'lint.fixAll',
            title: 'Fix All Safe Problems',
            category: 'Build',
            icon: 'i-lucide-wand-sparkles',
            menuGroup: 'Build',
            menuSection: 'Check',
            keywords: ['lint', 'fix', 'autofix'],
            when: inProject,
            run: () => void lint.fixAll()
          }
        ]
      : []),
    {
      id: 'pack.export',
      title: 'Build & Export Pack…',
      category: 'Build',
      // Its formats, Development Export and Send to Device stay commands;
      // the menus offer the profile's export and Export As… instead.
      surfaces: { menu: false },
      menuGroup: 'Build',
      menuSection: 'Package',
      icon: 'i-lucide-package',
      when: inProject,
      submenu: () => [
        {
          id: 'pack.export.formats',
          // Commands list these on their own, without the menu's condition.
          entries: whileProjectOpen([
            ...PACK_ARCHIVE_FORMATS.map(format =>
              format === 'mctemplate' || format === 'mcworld'
                ? worldArchiveMenuAction(
                    format,
                    templateWorlds(),
                    format === 'mcworld' ? exportWorldAction : exportTemplateAction,
                    worldDiscovery()
                  )
                : {
                    id: format === 'mcaddon' ? 'pack.exportMcaddon' : `pack.export.${format}`,
                    title: `.${format}`,
                    description: format === 'mcpack' ? 'One file per pack' : undefined,
                    category: 'Build',
                    icon: 'i-lucide-package',
                    run: () => void exportPackAction(format)
                  }
            ),
            ...(developmentExportAction || openExportDialog ? [{ type: 'divider' as const }] : []),
            ...(developmentExportAction
              ? [
                  {
                    id: 'pack.exportDevelopment',
                    title: 'Development Export',
                    description: 'The current build as .mcaddon, on its profile’s export channel',
                    category: 'Build',
                    icon: 'i-lucide-smartphone',
                    keywords: ['dev', 'phone', 'device', 'mcaddon'],
                    run: () => void developmentExportAction()
                  }
                ]
              : []),
            ...(sendToDeviceAction
              ? [
                  {
                    id: 'pack.sendToDevice',
                    title: 'Send to Device…',
                    description: 'Download the development build on a phone or tablet',
                    category: 'Build',
                    icon: 'i-lucide-qr-code',
                    keywords: ['phone', 'tablet', 'qr', 'device'],
                    when: () => sendToDeviceAvailable(),
                    run: () => sendToDeviceAction()
                  }
                ]
              : []),
            ...(exportProfileAction
              ? buildProfiles()
                  .filter(profile => profile.exports.length > 1)
                  .map(profile => ({
                    id: `pack.exportProfile.${profile.name}`,
                    title: `Export All for ${profile.name}`,
                    description: profileExports(profile),
                    category: 'Build',
                    icon: 'i-lucide-boxes',
                    keywords: ['export', 'profile', 'all'],
                    run: () => void exportProfileAction(profile.name)
                  }))
              : []),
            ...(openExportDialog
              ? [
                  {
                    id: 'pack.exportOptions',
                    title: 'Export Options…',
                    description: 'Choose packs, a world and the export channel',
                    category: 'Build',
                    icon: 'i-lucide-sliders-horizontal',
                    keywords: ['export', 'packs', 'channel', 'mcpack'],
                    run: () => openExportDialog()
                  }
                ]
              : [])
          ]),
          actions: []
        }
      ]
    }
  ]
}
