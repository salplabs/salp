import {
  useFeatureGroups,
  useFileActions,
  useFiles,
  useReferences,
  useTabs
} from '@salpland/ide-extension-api'
import { lazy, Loading } from 'solid-js'
import type { DependencyMode } from './dependency-view'

const DependencyView = lazy(() =>
  import('./dependency-view').then(module => ({ default: module.DependencyView }))
)

/**
 * File extensions in any case, as the index classifies files: `{[pP][nN][gG],…}`.
 */
function extensions(...names: string[]) {
  const anyCase = (name: string) =>
    [...name].map(c => `[${c.toLowerCase()}${c.toUpperCase()}]`).join('')
  return `{${names.map(anyCase).join(',')}}`
}

/** Files the project index links: definitions, functions, and the assets they name. */
const linkedFiles = [
  `**/*.${extensions('json', 'jsonc', 'mcfunction')}`,
  `**/*.${extensions('png', 'tga', 'jpg', 'jpeg', 'ogg', 'wav', 'fsb', 'mp3')}`
]

/**
 * Files unused-file hints can mark, as `salp_bedrock::unused_files` checks
 * them: textures (not UI or GUI ones), sounds, and the JSON of geometries,
 * animations, animation controllers, render controllers, particles, loot
 * tables and trade tables. None of them has events or component groups, so
 * a whole-file pattern never overrides a member's in `salp.check.usedElsewhere`.
 */
const keepableFiles = [
  `**/textures/**/*.${extensions('png', 'tga', 'jpg', 'jpeg')}`,
  '!**/textures/{ui,gui}/**',
  `**/sounds/**/*.${extensions('ogg', 'wav', 'fsb', 'mp3')}`,
  `**/{models,animations,animation_controllers,render_controllers,particles,loot_tables,trading}/**/*.${extensions('json')}`
]

export function activate() {
  const groups = useFeatureGroups()
  const references = useReferences()
  const files = useFiles()
  const tabs = useTabs()
  const register = (id: string, title: string, icon: string, mode: DependencyMode) =>
    tabs.register({
      id,
      title,
      reloadable: true,
      icon,
      render: ({ path }) => (
        <Loading>
          <DependencyView
            path={path}
            mode={mode}
            load={groups.get}
            references={references.get}
            files={files}
          />
        </Loading>
      )
    })
  register('graph', 'Dependencies', 'i-lucide-network', 'graph')
  register('usages', 'Usages', 'i-lucide-list-tree', 'incoming')
  const open = (id: string, path: string) => {
    if (!tabs.open(id, path)) throw new Error('Open a project first.')
  }
  const actions = useFileActions()
  const keep = keeper(files)
  actions.register({
    id: 'view',
    title: 'View Dependencies',
    icon: 'i-lucide-network',
    files: [`**/*.${extensions('json', 'jsonc', 'mcfunction')}`],
    placement: 'open',
    run: path => open('graph', path)
  })
  actions.register({
    id: 'usages',
    title: 'Show Usages',
    icon: 'i-lucide-list-tree',
    files: linkedFiles,
    run: path => open('usages', path)
  })
  actions.register({
    id: 'keep',
    title: 'Keep as Used',
    icon: 'i-lucide-bookmark-check',
    files: keepableFiles,
    run: keep
  })
}

/**
 * List a path in `salp.check.usedElsewhere` so unused hints and lints skip it. Keeps run
 * one at a time, so each reads what the one before wrote; each activation
 * has its own queue.
 */
function keeper(files: ReturnType<typeof useFiles>) {
  let queue: Promise<unknown> = Promise.resolve()
  return (path: string): Promise<void> => {
    // `editText` writes over exactly the text it read, or fails.
    const run = queue.then(async () => {
      const { CONFIG_PATH, keepPattern, withKept } = await import('./keep-list')
      await files.editText(CONFIG_PATH, config => {
        if (config === null) throw new Error('This project has no config.json.')
        return withKept(config, keepPattern(path))
      })
    })
    queue = run.catch(() => {})
    return run
  }
}
