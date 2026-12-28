import { createMemo, Show } from 'solid-js'
import {
  Badge,
  Button,
  Icon,
  ListItem,
  ListItemSeparator,
  Menu,
  type MenuItem,
  TooltipArea,
  ToolbarToggleButton,
  ToolbarButton,
  classes
} from '@salpland/ui'
import type { ProjectCatalogEntry } from '@salpland/ide-runtime/protocol'
import type { ProjectPackIcon } from '../../app/composables/useProjectPackIcons'
import {
  canDeleteProjectFiles,
  canLocateProject,
  canRemoveFromCatalog,
  displayProjectLocation,
  projectAttentionLabel,
  projectHue,
  projectInitials,
  projectOriginIcon,
  projectOriginLabel
} from '../../app/utils/libraryCatalog'
import { formatRelativeTime } from '../../app/utils/relativeTime'

type ProjectCardProps = {
  project: ProjectCatalogEntry
  icon?: ProjectPackIcon
  current?: boolean
  loading?: boolean
  catalogBusy: boolean
  variant?: 'row' | 'tile' | 'hero'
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
    () => displayProjectLocation(props.project.locationKey) ?? projectOriginLabel(props.project)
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
  const hero = () => props.variant === 'hero'
  const tile = () => props.variant === 'tile'
  return (
    <ListItem
      as="article"
      variant={hero() ? 'featured' : tile() ? 'card' : 'row'}
      data-current={props.current ? '' : undefined}
      headingLevel={3}
      onActivate={() => props.onOpen(props.project.id)}
      activateLabel={`Open ${props.project.name}`}
      activateDisabled={props.loading}
      leading={
        <ProjectIcon
          name={props.project.name}
          icon={props.icon}
          class={
            hero() ? 'size-16 rounded-xl text-xl' : tile() ? 'size-10 text-sm' : 'size-9 text-xs'
          }
        />
      }
      eyebrow={props.current ? 'Currently open' : 'Jump back in'}
      title={props.project.name}
      titleExtra={
        <Show when={props.current && !hero()}>
          <Badge label="Open" size="xs" tone="primary" />
        </Show>
      }
      meta={
        <>
          <TooltipArea
            content={location()}
            class="pointer-events-auto flex min-w-0 items-center gap-1.5"
          >
            <Icon name={projectOriginIcon(props.project)} size={12} class="shrink-0 opacity-75" />
            <span class="truncate">{location()}</span>
          </TooltipArea>
          <ListItemSeparator />
          <span class="shrink-0">{`Opened ${formatRelativeTime(new Date(props.project.lastOpenedAt).toISOString())}`}</span>
        </>
      }
      footer={
        attention() ? (
          <Badge tone="warning" variant="soft" size="xs" icon="shield-alert" label={attention()!} />
        ) : undefined
      }
      actions={
        <>
          <ToolbarToggleButton
            size="sm"
            icon="star"
            label={props.project.favorite ? 'Remove from favorites' : 'Add to favorites'}
            pressed={!!props.project.favorite}
            onPressedChange={() => props.onFavorite(props.project.id)}
            class={props.project.favorite || hero() ? undefined : 'salp-hover-actions'}
          />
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
              />
            )}
          />
          <Show when={hero()}>
            <Button
              class="ms-2"
              variant="outline"
              trailingIcon="arrow-right"
              label={props.current ? 'Show' : 'Continue'}
              aria-label={`Continue ${props.project.name}`}
              loading={props.loading}
              onClick={() => props.onOpen(props.project.id)}
            />
          </Show>
        </>
      }
    />
  )
}
