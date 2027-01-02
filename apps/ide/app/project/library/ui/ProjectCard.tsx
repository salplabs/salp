import { createMemo, Show } from 'solid-js'
import {
  Badge,
  ListItem,
  ListItemSeparator,
  Menu,
  type MenuItem,
  TooltipArea,
  ToolbarToggleButton,
  ToolbarButton,
  classes
} from '@salplabs/ui'
import type { ProjectCatalogEntry } from '@salplabs/ide-runtime/protocol'
import type { ProjectPackIcon } from '../useProjectPackIcons'
import {
  canDeleteProjectFiles,
  canLocateProject,
  canRemoveFromCatalog,
  displayProjectLocation,
  projectAttentionLabel,
  projectHue,
  projectInitials,
  projectOriginLabel
} from '../libraryCatalog'
import { formatRelativeTime } from '~/shared/relativeTime'

type ProjectCardProps = {
  project: ProjectCatalogEntry
  icon?: ProjectPackIcon
  /** The linked folder the project is in. */
  folder?: string
  current?: boolean
  loading?: boolean
  catalogBusy: boolean
  onOpen(id: string): void
  onFavorite(id: string): void
  onRename(project: ProjectCatalogEntry): void
  onLocate(id: string): void
  onRemove(project: ProjectCatalogEntry, deleteFiles: boolean): void
}
export function ProjectIcon(props: { name: string; icon?: ProjectPackIcon; class?: string }) {
  return (
    <span
      aria-hidden="true"
      style={{ '--project-hue': projectHue(props.name) }}
      class={classes(
        'grid shrink-0 place-items-center overflow-hidden rounded-lg bg-[linear-gradient(135deg,oklch(0.64_0.17_var(--project-hue)),oklch(0.46_0.16_calc(var(--project-hue)+40)))] font-semibold text-white',
        props.class
      )}
    >
      <Show when={props.icon} fallback={projectInitials(props.name)}>
        {icon => (
          <img
            src={icon().url}
            alt=""
            draggable="false"
            class={classes('size-full object-cover', {
              '[image-rendering:pixelated]': icon().pixelated
            })}
          />
        )}
      </Show>
    </span>
  )
}
export function ProjectCard(props: ProjectCardProps) {
  const attention = createMemo(() => projectAttentionLabel(props.project))
  const location = createMemo(
    () =>
      props.folder ??
      displayProjectLocation(props.project.locationKey) ??
      // Salp's own storage is where projects are unless something else is said.
      (props.project.origin === 'opfs' ? null : projectOriginLabel(props.project))
  )
  const menu = createMemo<MenuItem[][]>(() =>
    [
      [
        ...(canLocateProject(props.project)
          ? [
              {
                id: 'locate',
                label: 'Locate folder…',
                iconName: 'folder-search',
                onSelect: () => props.onLocate(props.project.id)
              }
            ]
          : []),
        {
          id: 'rename',
          label: 'Rename…',
          iconName: 'pencil',
          onSelect: () => props.onRename(props.project)
        }
      ],
      [
        ...(canRemoveFromCatalog(props.project, props.catalogBusy)
          ? [
              {
                id: 'remove',
                label: 'Remove from library',
                iconName: 'list-x',
                onSelect: () => props.onRemove(props.project, false)
              }
            ]
          : []),
        ...(canDeleteProjectFiles(props.project)
          ? [
              {
                id: 'delete',
                label: 'Delete project files',
                iconName: 'trash-2',
                danger: true,
                onSelect: () => props.onRemove(props.project, true)
              }
            ]
          : [])
      ]
    ].filter(group => group.length)
  )
  const opened = createMemo(() =>
    formatRelativeTime(new Date(props.project.lastOpenedAt).toISOString())
  )
  return (
    <ListItem
      as="article"
      variant="plain"
      headingLevel={3}
      onActivate={() => props.onOpen(props.project.id)}
      activateLabel={`Open ${props.project.name}`}
      activateDisabled={props.loading}
      leading={<ProjectIcon name={props.project.name} icon={props.icon} class="size-10 text-xs" />}
      title={props.project.name}
      titleExtra={
        <Show when={attention()}>
          {label => (
            <Badge tone="warning" variant="soft" size="xs" icon="shield-alert" label={label()} />
          )}
        </Show>
      }
      meta={
        <>
          <span class="shrink-0 first-letter:uppercase">
            {props.current ? 'Open now' : opened()}
          </span>
          <Show when={location()}>
            {location => (
              <>
                <ListItemSeparator />
                <TooltipArea
                  content={displayProjectLocation(props.project.locationKey) ?? location()}
                  class="pointer-events-auto block min-w-0 truncate"
                >
                  {location()}
                </TooltipArea>
              </>
            )}
          </Show>
        </>
      }
      actions={
        <>
          <Menu
            groups={menu()}
            ariaLabel={`More actions for ${props.project.name}`}
            placement="bottom-end"
            renderTrigger={attributes => (
              <ToolbarButton
                {...attributes}
                icon="ellipsis"
                label={`More actions for ${props.project.name}`}
                tooltip="More actions"
                size="sm"
                class="salp-hover-actions"
              />
            )}
          />
          <ToolbarToggleButton
            size="sm"
            icon="star"
            label={props.project.favorite ? 'Remove from favorites' : 'Add to favorites'}
            pressed={!!props.project.favorite}
            onPressedChange={() => props.onFavorite(props.project.id)}
            class="salp-hover-actions aria-pressed:bg-transparent! aria-pressed:text-[var(--salp-text-muted)]! aria-pressed:shadow-none! aria-pressed:[&_path]:fill-current"
          />
        </>
      }
    />
  )
}
