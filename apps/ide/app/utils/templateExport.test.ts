import { describe, expect, it, vi } from 'vitest'
import {
  archiveDownloadName,
  worldArchiveMenuAction,
  type TemplateExportTarget
} from './templateExport'

const worlds: TemplateExportTarget[] = [
  { name: 'Demo World', path: 'worlds/demo', location: 'project' },
  { name: 'Installed', path: '/com.mojang/minecraftWorlds/installed', location: 'minecraft' }
]

describe('archiveDownloadName', () => {
  it('names the world, its label and version as lowercase slugs', () => {
    expect(archiveDownloadName('Demo World', 'Dev', [1, 0, 3], 'mcworld')).toBe(
      'demo-world-dev-v1_0_3.mcworld'
    )
    expect(archiveDownloadName('a/b:c*d?e"f<g>h|i', undefined, [1, 0, 0], 'mctemplate')).toBe(
      'a-b-c-d-e-f-g-h-i-v1_0_0.mctemplate'
    )
    expect(archiveDownloadName(' \u0000.. ', undefined, [1, 0, 0], 'mcworld')).toBe(
      'world-v1_0_0.mcworld'
    )
  })
})

describe.each(['mctemplate', 'mcworld'] as const)('%s menu action', format => {
  it('lists project worlds, then installed worlds, and runs the chosen one', () => {
    const run = vi.fn()
    const action = worldArchiveMenuAction(format, worlds, run)
    expect(action.id).toBe(`pack.export.${format}`)
    expect(action.title).toBe(`.${format}`)
    const group = (typeof action.submenu === 'function' ? action.submenu() : action.submenu)?.[0]
    expect(group?.entries?.map(entry => ('title' in entry ? entry.title : entry.type))).toEqual([
      'Demo World',
      'divider',
      'Installed'
    ])
    const project = group?.entries?.[0]
    expect(project && 'id' in project && project.id).toBe(
      `pack.export.${format}:project:worlds/demo`
    )
    expect(project && 'icon' in project && project.icon).toBe('i-lucide-map')
    if (project && 'run' in project) project.run?.()
    expect(run).toHaveBeenCalledWith(worlds[0])
    const installed = group?.entries?.[2]
    if (installed && 'run' in installed) installed.run?.()
    expect(run).toHaveBeenLastCalledWith(worlds[1])
  })

  it.each([
    ['searching', 'Looking for worlds…'],
    ['ready', 'No worlds found'],
    ['failed', "Couldn't list worlds"]
  ] as const)('keeps an empty format visible and describes %s discovery', (status, description) => {
    const action = worldArchiveMenuAction(format, [], () => {}, status)
    const group = (typeof action.submenu === 'function' ? action.submenu() : action.submenu)?.[0]
    expect(action).toMatchObject({ keepWhenEmpty: true, description })
    expect(group?.entries).toEqual([])
  })

  it('has no description once worlds are known', () => {
    expect(worldArchiveMenuAction(format, worlds, () => {}, 'failed').description).toBeUndefined()
  })
})
