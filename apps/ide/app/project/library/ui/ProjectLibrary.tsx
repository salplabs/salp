import {
  createEffect,
  createMemo,
  createSignal,
  For,
  isPending,
  onSettled,
  Show,
  untrack
} from 'solid-js'
import {
  Badge,
  Button,
  ButtonGroup,
  ConfirmationDialog,
  Empty,
  Icon,
  Input,
  ListGroup,
  ListItem,
  LoadingState,
  Menu,
  PageSection,
  ToolbarButton
} from '@salplabs/ui'
import type { ProjectCatalogEntry } from '@salplabs/ide-runtime/protocol'
import { useToast } from '~/shell/notifications/useToast'
import {
  canRemoveFromCatalog,
  displayProjectLocation,
  filterCatalogProjects,
  projectNeedsAttention,
  selectRecentProjects
} from '../libraryCatalog'
import type { CreateProjectResult, LibraryCreateRequest } from '../libraryTypes'
import type { Accessor } from '@solidjs/signals'
import type { FileActionOptions } from '~/shell/actions/fileActions'
import type { useProjectWorkspace } from '../../useProjectWorkspace'
import type { useIdeFileIntake } from '~/files/useIdeFileIntake'
import type { ProjectPackIcon } from '../useProjectPackIcons'
import { LibraryWelcome } from './LibraryWelcome'
import { LibraryRename } from './LibraryRename'
import { LibraryFolderDrop } from './LibraryFolderDrop'
import { ProjectCard } from './ProjectCard'
import { NewProjectWindow } from './NewProjectWindow'

export type LibraryDependencies = {
  library: {
    readonly workspace: Pick<
      ReturnType<typeof useProjectWorkspace>,
      | 'hub'
      | 'catalogProjects'
      | 'libraries'
      | 'project'
      | 'scaffoldCatalog'
      | 'catalogBusy'
      | 'catalogLabel'
      | 'loading'
      | 'error'
      | 'openFolder'
      | 'linkLibrary'
      | 'toggleFavorite'
      | 'renameInCatalog'
      | 'locateProject'
      | 'unlinkLibrary'
      | 'ensureScaffoldCatalog'
    >
    readonly visible: Accessor<boolean>
    readonly icons: Accessor<Record<string, ProjectPackIcon>>
    readonly createRequest: Accessor<number>
    consumeCreateRequest(request: number): void
    openRecent(id: string): unknown
    remove(id: string, deleteFiles: boolean): unknown
    create(request: LibraryCreateRequest): Promise<CreateProjectResult>
  }
  files: { readonly intake: Pick<ReturnType<typeof useIdeFileIntake>, 'pick'> }
  shell: Pick<FileActionOptions, 'withDirtyGuard'>
}

const count = (value: number, noun: string) => `${value} ${noun}${value === 1 ? '' : 's'}`
export function ProjectLibrary(props: { session: LibraryDependencies }) {
  const library = () => props.session.library
  const workspace = () => library().workspace
  const [query, setQuery] = createSignal('')
  const [createOpen, setCreateOpen] = createSignal(false)
  const [intent, setIntent] = createSignal<{
    serial: number
    request: number
  } | null>(null)
  const [rename, setRename] = createSignal<ProjectCatalogEntry | null>(null)
  const [droppedFolder, setDroppedFolder] = createSignal<FileSystemDirectoryHandle | null>(null)
  const [confirmation, setConfirmation] = createSignal<{
    id: number
    kind: 'remove' | 'unlink'
    target: string
    name: string
    deleteFiles: boolean
  } | null>(null)
  let serial = 0,
    ticket = 0,
    disposed = false,
    pending: (() => void) | undefined
  onSettled(() => () => {
    disposed = true
    pending = undefined
  })
  const openFolder = (handle?: FileSystemDirectoryHandle) => {
    const { openFolder } = workspace()
    void props.session.shell.withDirtyGuard(() => openFolder(handle))
  }
  const openFiles = () => void props.session.files.intake.pick()
  const linkLibrary = () => void workspace().linkLibrary()
  /** Folder drops are handled here; the file intake leaves them alone and claims archives. */
  function dropFolder(event: DragEvent) {
    const items = [...(event.dataTransfer?.items ?? [])].filter(item => item.kind === 'file')
    if (!items.some(item => item.webkitGetAsEntry?.()?.isDirectory)) return
    event.preventDefault()
    // Handles must be requested while the drop event still owns its data.
    const handles = items.map(item => {
      try {
        return (
          item as DataTransferItem & { getAsFileSystemHandle?(): Promise<FileSystemHandle | null> }
        ).getAsFileSystemHandle?.()
      } catch {
        return undefined
      }
    })
    void Promise.all(handles.map(handle => handle?.catch(() => null))).then(resolved => {
      if (disposed) return
      const folders = resolved.filter(
        (handle): handle is FileSystemDirectoryHandle => handle?.kind === 'directory'
      )
      if (folders[0] && workspace().hub().canLinkLibrary) setDroppedFolder(folders[0])
      else
        useToast().add({
          id: 'library-drop',
          title: 'Could not open the folder',
          description: 'This browser can’t open dropped folders. Use Open folder instead.',
          color: 'error'
        })
    })
  }
  const openCreate = (request = 0) =>
    untrack(() => {
      if (workspace().loading()) return
      setIntent({ serial: ++serial, request })
    })
  const prepared = createMemo(() => {
    const next = intent()
    return next && untrack(() => workspace().ensureScaffoldCatalog()).then(() => next)
  })
  createEffect(prepared, {
    effect: next => {
      if (
        !next ||
        disposed ||
        next.serial !== serial ||
        (next.request && untrack(() => library().createRequest()) !== next.request)
      )
        return
      setCreateOpen(true)
      if (next.request) library().consumeCreateRequest(next.request)
    },
    // The workspace already shows this error as a toast.
    error: () => {}
  })
  createEffect(
    createMemo(
      () => [library().createRequest(), workspace().loading(), library().visible()] as const,
      {
        equals: (before, next) => before.every((value, index) => value === next[index])
      }
    ),
    ([request, loading, visible]) => {
      if (request && !loading && visible) openCreate(request)
    }
  )
  createEffect(
    createMemo(() => library().visible()),
    visible => {
      if (!visible) {
        serial++
        setIntent(null)
        setCreateOpen(false)
        pending = undefined
      }
    }
  )
  const ordered = createMemo(() =>
    selectRecentProjects([...workspace().catalogProjects()], Infinity)
  )
  const hero = createMemo(() => ordered()[0])
  const favorites = createMemo(() =>
    ordered().filter(project => project.favorite && project.id !== hero()?.id)
  )
  const recent = createMemo(() =>
    ordered().filter(project => !project.favorite && project.id !== hero()?.id)
  )
  const results = createMemo(() =>
    selectRecentProjects(
      filterCatalogProjects([...workspace().catalogProjects()], query()),
      Infinity
    )
  )
  const attention = createMemo(
    () => workspace().catalogProjects().filter(projectNeedsAttention).length
  )
  const canCreate = () =>
    workspace().hub().canCreateOpfs ||
    workspace().hub().canUseNative ||
    workspace().libraries().length > 0
  const cardActions = {
    get catalogBusy() {
      return workspace().catalogBusy()
    },
    onOpen: (id: string) => void library().openRecent(id),
    onFavorite: (id: string) => void workspace().toggleFavorite(id),
    onRename: (project: ProjectCatalogEntry) => setRename(project),
    onLocate: (id: string) => void workspace().locateProject(id),
    onRemove: (project: ProjectCatalogEntry, deleteFiles: boolean) =>
      setConfirmation({
        id: ++ticket,
        kind: 'remove',
        target: project.id,
        name: project.name,
        deleteFiles
      })
  }
  const create = async (request: LibraryCreateRequest): Promise<CreateProjectResult> =>
    workspace().loading()
      ? { kind: 'failed', message: 'Wait for the current project to finish opening.' }
      : library().create(request)
  const cancelCreate = () => {
    pending = undefined
    setCreateOpen(false)
  }
  return (
    <div
      class="relative h-full overflow-auto bg-[var(--salp-surface)]"
      data-native-project-library
      data-salp-drop-zone="library"
      onDrop={dropFolder}
    >
      <main class="mx-auto flex max-w-4xl flex-col gap-8 px-4 py-8 sm:px-6 md:py-12">
        <Show
          when={
            workspace().catalogProjects().length || workspace().catalogBusy() || workspace().error()
          }
          fallback={
            <LibraryWelcome
              hub={workspace().hub()}
              busy={workspace().loading()}
              preparing={isPending(prepared)}
              canCreate={canCreate()}
              onCreate={() => openCreate()}
              onOpen={() => openFolder()}
              onImport={openFiles}
              onLink={linkLibrary}
            />
          }
        >
          <header class="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
            <div class="min-w-0">
              <h1 class="text-2xl font-semibold tracking-tight text-[var(--salp-text-highlighted)]">
                Library
              </h1>
              <p class="mt-1 text-sm text-[var(--salp-text-muted)]">
                {count(workspace().catalogProjects().length, 'project')}
                <Show when={attention()}>
                  <span aria-hidden="true"> · </span>
                  <span class="text-[var(--salp-warning)]">{`${attention()} need${attention() === 1 ? 's' : ''} attention`}</span>
                </Show>
              </p>
            </div>
            <div class="flex min-w-0 items-center gap-2">
              <Input
                class="min-w-0 flex-1 sm:w-56 sm:flex-none"
                size="sm"
                ariaLabel="Search projects"
                placeholder="Search projects…"
                leading={<Icon name="search" />}
                clearable
                value={query()}
                onValueChange={setQuery}
                inputProps={{
                  onKeyDown: event => {
                    if (event.key === 'Enter') {
                      const first = results()[0]
                      if (first) void library().openRecent(first.id)
                    } else if (event.key === 'Escape') setQuery('')
                  }
                }}
              />
              <ButtonGroup ariaLabel="Open project">
                <Button
                  data-testid="hub-open"
                  variant="outline"
                  icon="folder-open"
                  loading={workspace().loading()}
                  disabled={!(workspace().hub().canOpenFolder || workspace().hub().canUseNative)}
                  onClick={() => openFolder()}
                >
                  Open
                </Button>
                <Menu
                  ariaLabel="More ways to open projects"
                  placement="bottom-end"
                  groups={[
                    [
                      {
                        id: 'import',
                        label: 'Open files or import project',
                        iconName: 'file-input',
                        disabled: workspace().loading(),
                        onSelect: openFiles
                      },
                      ...(workspace().hub().canLinkLibrary
                        ? [
                            {
                              id: 'link',
                              label: 'Link a projects folder',
                              iconName: 'folder-tree',
                              disabled: workspace().loading(),
                              onSelect: linkLibrary
                            }
                          ]
                        : [])
                    ]
                  ]}
                  renderTrigger={attributes => (
                    <ToolbarButton
                      {...attributes}
                      icon="chevron-down"
                      label="More ways to open projects"
                      tooltip="More"
                      variant="outline"
                    />
                  )}
                />
              </ButtonGroup>
              <Button
                data-testid="hub-create"
                icon="plus"
                tone="primary"
                variant="solid"
                loading={isPending(prepared)}
                disabled={!canCreate()}
                onClick={() => openCreate()}
              >
                New project
              </Button>
            </div>
          </header>
          <Show when={workspace().catalogBusy() && workspace().catalogLabel()}>
            <LoadingState variant="inline" label={workspace().catalogLabel()!} />
          </Show>
          <Show
            when={query().trim()}
            fallback={
              <>
                <Show when={hero()}>
                  {project => (
                    <ProjectCard
                      {...cardActions}
                      project={project()}
                      icon={library().icons()[project().id]}
                      current={project().id === workspace().project()?.id}
                      loading={workspace().loading()}
                      variant="hero"
                    />
                  )}
                </Show>
                <Show when={favorites().length}>
                  <PageSection title="Favorites" count={favorites().length}>
                    <div class="grid gap-2 sm:grid-cols-2">
                      <For each={favorites()} keyed={project => project.id}>
                        {project => (
                          <ProjectCard
                            {...cardActions}
                            project={project()}
                            icon={library().icons()[project().id]}
                            current={project().id === workspace().project()?.id}
                            loading={workspace().loading()}
                            variant="tile"
                          />
                        )}
                      </For>
                    </div>
                  </PageSection>
                </Show>
                <Show when={recent().length}>
                  <PageSection title="Recent" count={recent().length}>
                    <ListGroup>
                      <For each={recent()} keyed={project => project.id}>
                        {project => (
                          <ProjectCard
                            {...cardActions}
                            project={project()}
                            icon={library().icons()[project().id]}
                            current={project().id === workspace().project()?.id}
                            loading={workspace().loading()}
                          />
                        )}
                      </For>
                    </ListGroup>
                  </PageSection>
                </Show>
              </>
            }
          >
            <PageSection title={count(results().length, 'result')}>
              <Show
                when={results().length}
                fallback={
                  <Empty
                    icon="search-x"
                    title={`No projects match “${query().trim()}”`}
                    actions={
                      <Button variant="ghost" onClick={() => setQuery('')}>
                        Clear search
                      </Button>
                    }
                  />
                }
              >
                <ListGroup>
                  <For each={results()} keyed={project => project.id}>
                    {project => (
                      <ProjectCard
                        {...cardActions}
                        project={project()}
                        icon={library().icons()[project().id]}
                        current={project().id === workspace().project()?.id}
                        loading={workspace().loading()}
                      />
                    )}
                  </For>
                </ListGroup>
              </Show>
            </PageSection>
          </Show>
          <Show when={!query().trim() && workspace().hub().canLinkLibrary}>
            <PageSection
              title="Linked folders"
              count={workspace().libraries().length || undefined}
              actions={
                <Show when={workspace().libraries().length}>
                  <Button
                    icon="link"
                    size="xs"
                    variant="ghost"
                    disabled={workspace().loading()}
                    onClick={linkLibrary}
                  >
                    Link folder
                  </Button>
                </Show>
              }
            >
              <Show
                when={workspace().libraries().length}
                fallback={
                  <Empty
                    variant="inline"
                    class="rounded-xl border border-dashed border-[var(--salp-border-accented)] px-4 py-3"
                    icon="folder-tree"
                    title="Link a projects folder"
                    description="Every project inside shows up here automatically."
                    actions={
                      <Button
                        variant="outline"
                        size="xs"
                        icon="link"
                        disabled={workspace().loading()}
                        onClick={linkLibrary}
                      >
                        Link folder
                      </Button>
                    }
                  />
                }
              >
                <ListGroup>
                  <For each={workspace().libraries()} keyed={library => library.id}>
                    {library => (
                      <ListItem
                        leading={
                          <span class="grid size-9 place-items-center rounded-lg bg-[var(--salp-surface-elevated)] text-[var(--salp-text-muted)]">
                            <Icon name="folder-tree" size={16} />
                          </span>
                        }
                        title={library().name}
                        meta={
                          <span class="truncate">
                            {displayProjectLocation(library().locationKey)}
                          </span>
                        }
                        actions={
                          <>
                            <Show when={library().permission !== 'granted'}>
                              <Badge
                                class="me-1"
                                tone="warning"
                                variant="soft"
                                size="xs"
                                icon="shield-alert"
                                label={
                                  library().permission === 'missing' ? 'Missing' : 'Needs access'
                                }
                              />
                            </Show>
                            <ToolbarButton
                              icon="unlink"
                              size="sm"
                              label={`Unlink ${library().name}`}
                              tooltip="Unlink"
                              disabled={workspace().loading()}
                              onClick={() =>
                                setConfirmation({
                                  id: ++ticket,
                                  kind: 'unlink',
                                  target: library().id,
                                  name: library().name,
                                  deleteFiles: false
                                })
                              }
                            />
                          </>
                        }
                      />
                    )}
                  </For>
                </ListGroup>
              </Show>
            </PageSection>
          </Show>
        </Show>
      </main>
      <LibraryFolderDrop
        folder={droppedFolder()}
        onClose={() => setDroppedFolder(null)}
        onProject={openFolder}
        onLibrary={handle => void workspace().linkLibrary(handle)}
      />
      <LibraryRename
        target={rename()}
        onClose={() => setRename(null)}
        onRename={(id, name) => void workspace().renameInCatalog(id, name)}
      />
      <ConfirmationDialog
        ticket={
          confirmation()
            ? {
                id: confirmation()!.id,
                title:
                  confirmation()!.kind === 'unlink'
                    ? 'Unlink project folder?'
                    : confirmation()!.deleteFiles
                      ? 'Delete project files?'
                      : 'Remove from library?',
                description:
                  confirmation()!.kind === 'unlink'
                    ? `Salp will stop listing projects from ${confirmation()!.name}. Files on disk stay untouched.`
                    : confirmation()!.deleteFiles
                      ? `Permanently delete “${confirmation()!.name}” and its files from managed storage? This cannot be undone.`
                      : `Remove “${confirmation()!.name}” from your library? Files on disk will be kept.`,
                danger: confirmation()!.deleteFiles,
                confirmLabel:
                  confirmation()!.kind === 'unlink'
                    ? 'Unlink folder'
                    : confirmation()!.deleteFiles
                      ? 'Delete files'
                      : 'Remove'
              }
            : null
        }
        onResolve={(id, confirmed) => {
          const target = confirmation()
          if (!target || target.id !== id) return
          setConfirmation(null)
          if (confirmed) {
            if (target.kind === 'unlink') void workspace().unlinkLibrary(target.target)
            else if (target.deleteFiles) void library().remove(target.target, true)
            else {
              const project = workspace()
                .catalogProjects()
                .find(entry => entry.id === target.target)
              if (project && canRemoveFromCatalog(project, workspace().catalogBusy()))
                void library().remove(target.target, false)
            }
          }
        }}
      />
      <NewProjectWindow
        workspace={workspace()}
        open={createOpen()}
        onClose={cancelCreate}
        onCreate={create}
        onLink={() => {
          pending = linkLibrary
          setCreateOpen(false)
        }}
        onAfterClose={() => {
          const run = pending
          pending = undefined
          if (!disposed) run?.()
        }}
      />
    </div>
  )
}
