import { For, Show } from 'solid-js'
import { Empty, SidebarSections, SidebarView, SidebarViewChip } from '@salplabs/ui'
import { ProjectIcon } from '../library/ProjectCard'
import type { Explorer } from '../runtime/explorer'
import type { WorkbenchProject } from '../runtime/host'
import { ExplorerFiles } from './ExplorerFiles'
import { OpenEditors } from './OpenEditors'
import { SavedGroups } from './SavedGroups'

/** `project` carries the loaded pack icon so the header matches the title bar and library. */
export function SolidExplorer(props: { explorer: Explorer; project?: WorkbenchProject | null }) {
  return (
    <SidebarView
      title={props.explorer.projectName()}
      icon="files"
      eyebrow="Project"
      description="Browse and organize your project files"
      leading={
        <Show when={props.explorer.hasProject()}>
          <ProjectIcon
            name={props.explorer.projectName()}
            icon={props.project?.icon}
            class="size-5 rounded-md text-4xs"
          />
        </Show>
      }
      meta={
        props.explorer.packs().length ? (
          <For each={props.explorer.packs()}>
            {pack => (
              <SidebarViewChip
                label={pack.name}
                color={pack.color}
                ariaLabel={`Reveal ${pack.name} folder`}
                onClick={() => props.explorer.revealPack(pack.path)}
              />
            )}
          </For>
        ) : undefined
      }
      busy={props.explorer.loading() || props.explorer.pending()}
      class="salp-solid-explorer"
    >
      <Show
        when={props.explorer.hasProject()}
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
          <OpenEditors explorer={props.explorer} />
          <Show when={props.explorer.savedGroups}>{saved => <SavedGroups saved={saved()} />}</Show>
          <ExplorerFiles explorer={props.explorer} />
        </SidebarSections>
      </Show>
    </SidebarView>
  )
}
