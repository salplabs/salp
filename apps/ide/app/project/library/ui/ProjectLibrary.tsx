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
  ActionList,
  Button,
  ConfirmationDialog,
  Empty,
  LoadingState,
  Menu,
  type MenuItem
} from '@salplabs/ui'
import type { ProjectCatalogEntry } from '@salplabs/ide-runtime/protocol'
import { useToast } from '~/shell/notifications/useToast'
import { canRemoveFromCatalog, displayProjectLocation, sortProjects } from '../libraryCatalog'
import type {
  CreateProjectResult,
  LibraryCreateRequest,
  LibraryDependencies
} from '../libraryTypes'
import { LibraryWelcome } from './LibraryWelcome'
import { LibraryPanel } from './LibraryPanel'
import { LibraryRename } from './LibraryRename'
import { LibraryFolderDrop } from './LibraryFolderDrop'
import { ProjectCard } from './ProjectCard'
import { NewProjectWindow } from './NewProjectWindow'

export function ProjectLibrary(props: { session: LibraryDependencies }) {
  const library = () => props.session.library
  const workspace = () => library().workspace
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
    void openFolder(handle)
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
  const projects = () => workspace().catalogProjects()
  const groups = createMemo(() => {
    const ordered = sortProjects(projects())
    return [
      { label: 'Favorites', projects: ordered.filter(project => project.favorite) },
      { label: 'Recent', projects: ordered.filter(project => !project.favorite) }
    ].filter(group => group.projects.length)
  })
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
  const unlink = (folder: { id: string; name: string; locationKey: string }) =>
    setConfirmation({
      id: ++ticket,
      kind: 'unlink',
      target: folder.id,
      name: displayProjectLocation(folder.locationKey) ?? folder.name,
      deleteFiles: false
    })
  /** The ways to get another project, and the linked folders. */
  const actions = createMemo((): MenuItem[][] => {
    const disabled = workspace().loading()
    const { canOpenFolder, canUseNative, canLinkLibrary } = workspace().hub()
    return [
      [
        {
          id: 'hub-create',
          label: 'New project',
          iconName: 'plus',
          tone: 'primary',
          disabled: disabled || !canCreate(),
          loading: isPending(prepared),
          onSelect: () => openCreate()
        },
        ...(canOpenFolder || canUseNative
          ? [
              {
                id: 'hub-open',
                label: 'Open folder',
                iconName: 'folder-open',
                disabled,
                onSelect: () => openFolder()
              }
            ]
          : []),
        ...(canLinkLibrary
          ? [
              {
                id: 'hub-link',
                label: 'Link a projects folder',
                iconName: 'folder-tree',
                disabled,
                onSelect: linkLibrary
              }
            ]
          : []),
        {
          id: 'hub-import',
          label: 'Import add-on',
          iconName: 'file-input',
          disabled,
          onSelect: openFiles
        }
      ],
      workspace()
        .libraries()
        .map(folder => ({
          id: `folder:${folder.id}`,
          label: folder.name,
          iconName: 'folder',
          ...(folder.permission === 'granted'
            ? {}
            : {
                badge: folder.permission === 'missing' ? 'Missing' : 'Needs access',
                badgeTone: 'warning' as const
              }),
          children: [
            [
              {
                id: `unlink:${folder.id}`,
                label: 'Unlink folder…',
                description: displayProjectLocation(folder.locationKey) ?? undefined,
                iconName: 'unlink',
                disabled,
                onSelect: () => unlink(folder)
              }
            ]
          ]
        }))
    ]
  })
  const welcome = () =>
    !projects().length &&
    !workspace().libraries().length &&
    !workspace().catalogBusy() &&
    !workspace().error()
  return (
    <div
      class="@container-size relative isolate h-full p-px"
      data-native-project-library
      data-salp-drop-zone="library"
      onDrop={dropFolder}
    >
      <LibraryPanel cutout={!welcome()} />
      <div class="h-full overflow-auto rounded-[calc(var(--salp-floating-radius)-1px)]">
        <Show
          when={!welcome()}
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
          <main
            class="mx-auto grid max-w-3xl gap-x-16 px-5 py-8 @6xl:ms-[11%] @6xl:ps-0 @3xl:grid-cols-[minmax(0,1fr)_13.5rem] @3xl:py-20"
            data-testid="library-content"
          >
            <header class="flex h-8 items-center justify-between">
              <h1 class="text-xl font-semibold text-[var(--salp-text-highlighted)]">Projects</h1>
              <div class="@3xl:hidden">
                <Menu
                  ariaLabel="Add project"
                  placement="bottom-end"
                  groups={actions()}
                  renderTrigger={attributes => (
                    <Button {...attributes} variant="outline" icon="plus" data-tour="add-project">
                      Add project
                    </Button>
                  )}
                />
              </div>
            </header>
            <div class="mt-4 min-w-0">
              <Show when={workspace().catalogBusy() && workspace().catalogLabel()}>
                <LoadingState class="mb-4" variant="inline" label={workspace().catalogLabel()!} />
              </Show>
              <For each={groups()} keyed={group => group.label}>
                {group => (
                  <section class="-mx-3 not-first:mt-6" aria-label={group().label}>
                    <Show when={groups().length > 1}>
                      <h2 class="px-3 pb-1 text-xs font-medium text-[var(--salp-text-dimmed)]">
                        {group().label}
                      </h2>
                    </Show>
                    <For each={group().projects} keyed={project => project.id}>
                      {project => (
                        <ProjectCard
                          {...cardActions}
                          project={project()}
                          icon={library().icons()[project().id]}
                          folder={
                            workspace()
                              .libraries()
                              .find(folder => folder.id === project().libraryId)?.name
                          }
                          current={project().id === workspace().project()?.id}
                          loading={workspace().loading()}
                        />
                      )}
                    </For>
                  </section>
                )}
              </For>
              <Show when={!projects().length && !workspace().catalogBusy()}>
                <Empty
                  icon="folder-tree"
                  title="No projects yet"
                  description={
                    workspace().libraries().length
                      ? `Projects in ${workspace()
                          .libraries()
                          .map(folder => folder.name)
                          .join(', ')} show up here.`
                      : undefined
                  }
                />
              </Show>
            </div>
            <ActionList
              ariaLabel="Add project"
              class="sticky top-18.5 col-start-2 row-span-2 row-start-1 -mt-1.5 self-start text-[var(--salp-text-muted)]! @max-3xl:hidden [&_[data-tone=primary]]:text-[var(--salp-text-highlighted)]"
              groups={actions()}
            />
          </main>
        </Show>
      </div>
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
