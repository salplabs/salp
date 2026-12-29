import { createMemo, For, Show } from 'solid-js'
import { Empty, SidebarSections, SidebarView, SidebarViewChip } from '@salpland/ui'
import { ProjectIcon } from '../library/ProjectCard'
import type { WorkbenchProject } from '../runtime/host'
import { useSolidSidebarHost } from '../sidebar/SidebarContext'
import type { SolidExplorerProps } from './types'
import { OpenEditors } from './OpenEditors'
import { SavedGroups } from './SavedGroups'
import { ExplorerFiles } from './ExplorerFiles'

/** Native Explorer presentation; each section owns its interaction lifecycle. */
/** `project` carries the loaded pack icon so the header matches the title bar and library. */
export function SolidExplorer(props: SolidExplorerProps & { project?: WorkbenchProject | null }) {
  const sidebar = useSolidSidebarHost()
  const name = () => sidebar.state?.projectName || props.state.projectName || 'File Explorer'
  // Root pack folders carry a pack accent; they double as a glanceable summary of what the project contains.
  let lastPacks: readonly { key: string; name: string; color: string }[] = []
  const packs = createMemo(() => {
    if (props.state.filter.active) return lastPacks
    const found: { key: string; name: string; color: string }[] = []
    for (const row of props.state.rows) {
      if (row.type !== 'entry' || row.depth || row.kind !== 'directory') continue
      const { color } = props.state.resolveIcon(row.path, row.kind)
      if (color) found.push({ key: row.key, name: row.name, color })
    }
    lastPacks = found
    return lastPacks
  })
  return (
    <SidebarView
      title={name()}
      icon="files"
      eyebrow="Project"
      description="Browse and organize your project files"
      leading={
        props.state.hasProject ? (
          <ProjectIcon
            name={name()}
            icon={props.project?.icon}
            class="size-5 rounded-md text-4xs"
          />
        ) : undefined
      }
      meta={
        packs().length ? (
          <For each={packs()}>
            {pack => (
              <SidebarViewChip
                label={pack.name}
                color={pack.color}
                ariaLabel={`Reveal ${pack.name} folder`}
                onClick={() => props.commands.revealExplorerEntry(pack.key)}
              />
            )}
          </For>
        ) : undefined
      }
      busy={props.state.loading || props.state.pending}
      class="salp-solid-explorer"
    >
      <Show
        when={props.state.hasProject}
        fallback={
          <Empty
            variant="sidebar"
            icon="folder"
            title="No project open"
            description="Open a project from the library to browse and organize its files."
          />
        }
      >
        <SidebarSections storageKey="explorer">
          <OpenEditors state={props.state} commands={props.commands} />
          <SavedGroups state={props.state} commands={props.commands} />
          <ExplorerFiles state={props.state} commands={props.commands} />
        </SidebarSections>
      </Show>
    </SidebarView>
  )
}
