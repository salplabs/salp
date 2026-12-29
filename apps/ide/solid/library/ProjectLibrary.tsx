import {
  createEffect,
  createMemo,
  createSignal,
  For,
  isPending,
  onCleanup,
  onSettled,
  Show,
  untrack
} from 'solid-js'
import {
  Alert,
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
} from '@salpland/ui'
import type { ProjectCatalogEntry } from '@salpland/ide-runtime/protocol'
import {
  canRemoveFromCatalog,
  displayProjectLocation,
  filterCatalogProjects,
  projectNeedsAttention,
  selectRecentProjects
} from '../../app/utils/libraryCatalog'
import type { LibraryCreateRequest } from '../../app/utils/libraryTypes'
import type { LibraryModel } from './contracts'
import { LibraryWelcome } from './LibraryWelcome'
import { LibraryRename } from './LibraryRename'
import { LibraryFolderDrop } from './LibraryFolderDrop'
import { ProjectCard } from './ProjectCard'
import { NewProjectWindow } from './NewProjectWindow'

const count = (value: number, noun: string) => `${value} ${noun}${value === 1 ? '' : 's'}`
export function ProjectLibrary(props: { model: LibraryModel }) {
  const state = () => props.model.state
  const [query, setQuery] = createSignal('')
  const [createOpen, setCreateOpen] = createSignal(false)
  const [intent, setIntent] = createSignal<{
    serial: number
    request: number
  } | null>(null)
  const [error, setError] = createSignal<string | null>(null)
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
  const commands = () => untrack(() => props.model.commands)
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
      if (folders[0] && state().hub.canLinkLibrary) setDroppedFolder(folders[0])
      else setError('This browser cannot open dropped folders. Use Open folder instead.')
    })
  }
  const openCreate = (request = 0) =>
    untrack(() => {
      if (state().loading) return
      setError(null)
      setIntent({ serial: ++serial, request })
    })
  const prepared = createMemo(() => {
    const next = intent()
    const owner = props.model
    if (!next) return null
    const abort = new AbortController()
    onCleanup(() => abort.abort())
    return owner.commands.prepareCreate(abort.signal).then(() => ({ ...next, owner }))
  })
  createEffect(prepared, {
    effect: next => {
      if (
        !next ||
        disposed ||
        untrack(() => props.model) !== next.owner ||
        next.serial !== serial ||
        (next.request && untrack(() => state().createRequest) !== next.request)
      )
        return
      setCreateOpen(true)
      if (next.request) commands().consumeCreateRequest(next.request)
    },
    error: cause => {
      if (!disposed) setError(cause instanceof Error ? cause.message : String(cause))
    }
  })
  createEffect(
    createMemo(() => [state().createRequest, state().loading, state().visible] as const, {
      equals: (before, next) => before.every((value, index) => value === next[index])
    }),
    ([request, loading, visible]) => {
      if (request && !loading && visible) openCreate(request)
    }
  )
  createEffect(
    createMemo(() => state().visible),
    visible => {
      if (!visible) {
        serial++
        setIntent(null)
        setCreateOpen(false)
        pending = undefined
      }
    }
  )
  const ordered = createMemo(() => selectRecentProjects([...state().projects], Infinity))
  const hero = createMemo(() => ordered()[0])
  const favorites = createMemo(() =>
    ordered().filter(project => project.favorite && project.id !== hero()?.id)
  )
  const recent = createMemo(() =>
    ordered().filter(project => !project.favorite && project.id !== hero()?.id)
  )
  const results = createMemo(() =>
    selectRecentProjects(filterCatalogProjects([...state().projects], query()), Infinity)
  )
  const attention = createMemo(() => state().projects.filter(projectNeedsAttention).length)
  const canCreate = () =>
    state().hub.canCreateOpfs || state().hub.canUseNative || state().libraries.length > 0
  const cardActions = {
    get catalogBusy() {
      return state().catalogBusy
    },
    onOpen: (id: string) => commands().openRecent(id),
    onFavorite: (id: string) => commands().favorite(id),
    onRename: (project: ProjectCatalogEntry) => setRename(project),
    onLocate: (id: string) => commands().locate(id),
    onRemove: (project: ProjectCatalogEntry, deleteFiles: boolean) =>
      setConfirmation({
        id: ++ticket,
        kind: 'remove',
        target: project.id,
        name: project.name,
        deleteFiles
      })
  }
  /** The window stays open, busy, until the project opened or failed. */
  const submit = (request: LibraryCreateRequest) => commands().create(request)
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
        <Show when={state().error || error()}>
          <Alert tone="danger" title={state().error || error() || ''} />
        </Show>
        <Show
          when={state().projects.length || state().catalogBusy || state().error}
          fallback={
            <LibraryWelcome
              hub={state().hub}
              busy={state().loading}
              preparing={isPending(prepared)}
              canCreate={canCreate()}
              onCreate={() => openCreate()}
              onOpen={() => commands().openFolder()}
              onImport={() => commands().openFiles()}
              onLink={() => commands().linkLibrary()}
            />
          }
        >
          <header class="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
            <div class="min-w-0">
              <h1 class="text-2xl font-semibold tracking-tight text-[var(--salp-text-highlighted)]">
                Library
              </h1>
              <p class="mt-1 text-sm text-[var(--salp-text-muted)]">
                {count(state().projects.length, 'project')}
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
                      if (first) commands().openRecent(first.id)
                    } else if (event.key === 'Escape') setQuery('')
                  }
                }}
              />
              <ButtonGroup ariaLabel="Open project">
                <Button
                  data-testid="hub-open"
                  variant="outline"
                  icon="folder-open"
                  loading={state().loading}
                  disabled={!(state().hub.canOpenFolder || state().hub.canUseNative)}
                  onClick={() => commands().openFolder()}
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
                        disabled: state().loading,
                        onSelect: () => commands().openFiles()
                      },
                      ...(state().hub.canLinkLibrary
                        ? [
                            {
                              id: 'link',
                              label: 'Link a projects folder',
                              iconName: 'folder-tree',
                              disabled: state().loading,
                              onSelect: () => commands().linkLibrary()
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
          <Show when={state().catalogBusy && state().catalogLabel}>
            <LoadingState variant="inline" label={state().catalogLabel!} />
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
                      icon={state().icons[project().id]}
                      current={project().id === state().currentId}
                      loading={state().loading}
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
                            icon={state().icons[project().id]}
                            current={project().id === state().currentId}
                            loading={state().loading}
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
                            icon={state().icons[project().id]}
                            current={project().id === state().currentId}
                            loading={state().loading}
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
                        icon={state().icons[project().id]}
                        current={project().id === state().currentId}
                        loading={state().loading}
                      />
                    )}
                  </For>
                </ListGroup>
              </Show>
            </PageSection>
          </Show>
          <Show when={!query().trim() && state().hub.canLinkLibrary}>
            <PageSection
              title="Linked folders"
              count={state().libraries.length || undefined}
              actions={
                <Show when={state().libraries.length}>
                  <Button
                    icon="link"
                    size="xs"
                    variant="ghost"
                    disabled={state().loading}
                    onClick={() => commands().linkLibrary()}
                  >
                    Link folder
                  </Button>
                </Show>
              }
            >
              <Show
                when={state().libraries.length}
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
                        disabled={state().loading}
                        onClick={() => commands().linkLibrary()}
                      >
                        Link folder
                      </Button>
                    }
                  />
                }
              >
                <ListGroup>
                  <For each={state().libraries} keyed={library => library.id}>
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
                              disabled={state().loading}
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
        onProject={handle => commands().openDroppedFolder(handle)}
        onLibrary={handle => commands().linkDroppedFolder(handle)}
      />
      <LibraryRename
        target={rename()}
        onClose={() => setRename(null)}
        onRename={(id, name) => commands().rename(id, name)}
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
            if (target.kind === 'unlink') commands().unlink(target.target)
            else if (target.deleteFiles) commands().remove(target.target, true)
            else {
              const project = state().projects.find(entry => entry.id === target.target)
              if (project && canRemoveFromCatalog(project, state().catalogBusy))
                commands().remove(target.target, false)
            }
          }
        }}
      />
      <NewProjectWindow
        state={state()}
        open={createOpen()}
        onClose={cancelCreate}
        onCreate={submit}
        onLink={() => {
          pending = () => commands().linkLibrary()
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
