import { fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { testScaffoldCatalog } from '../../../../test/scaffoldCatalog'
import { preferenceSnapshot, resetPreference } from '~/settings/preferences'
import { useToast } from '~/shell/notifications/useToast'
import type { LibraryDependencies, CreateProjectResult } from '../libraryTypes'
import { testState } from '../../../../test/testState'
import { ProjectLibrary } from './ProjectLibrary'

const cleanup: Array<() => void> = []
afterEach(() => {
  cleanup
    .splice(0)
    .reverse()
    .forEach(close => close())
  localStorage.removeItem('salp.newProject.preferences')
})
type Library = LibraryDependencies['library']
type Read<K extends keyof Library['workspace']> = Library['workspace'][K] extends () => infer V
  ? V
  : never
type Snapshot = {
  visible: boolean
  hub: Read<'hub'>
  projects: Read<'catalogProjects'>
  libraries: Read<'libraries'>
  catalog: Read<'scaffoldCatalog'>
  createRequest: number
  catalogBusy: boolean
  catalogLabel: string | null
  loading: boolean
  error: string | null
}
function snapshot(): Snapshot {
  return {
    visible: true,
    hub: {
      canOpenFolder: true,
      canCreateOpfs: true,
      canLinkLibrary: true,
      canUseNative: false,
      fileSystemAccess: true,
      runtime: 'web'
    },
    projects: [],
    libraries: [],
    catalog: testScaffoldCatalog,
    createRequest: 0,
    catalogBusy: false,
    catalogLabel: null,
    loading: false,
    error: null
  }
}
function project(id: string, time: number) {
  return {
    id,
    name: id,
    origin: 'opfs' as const,
    locationKey: `opfs:${id}`,
    createdAt: 1,
    lastOpenedAt: time,
    permission: 'granted' as const,
    valid: true
  }
}
function fixture(
  initial = snapshot(),
  overrides: Partial<Record<'create' | 'prepareCreate', ReturnType<typeof vi.fn>>> = {}
) {
  const live = testState(initial)
  const state = () => live.state
  const commands = {
    openRecent: vi.fn(),
    linkLibrary: vi.fn(),
    favorite: vi.fn(),
    rename: vi.fn(),
    remove: vi.fn(),
    locate: vi.fn(),
    prepareCreate: vi.fn(async () => state().catalog),
    consumeCreateRequest: vi.fn(),
    create: vi.fn(async (): Promise<CreateProjectResult> => ({ kind: 'created' })),
    ...overrides
  }
  const session = {
    library: {
      visible: () => state().visible,
      createRequest: () => state().createRequest,
      icons: () => ({}),
      openRecent: commands.openRecent,
      remove: commands.remove,
      create: commands.create,
      consumeCreateRequest: commands.consumeCreateRequest,
      workspace: {
        hub: () => state().hub,
        catalogProjects: () => state().projects,
        libraries: () => state().libraries,
        scaffoldCatalog: () => state().catalog,
        catalogBusy: () => state().catalogBusy,
        catalogLabel: () => state().catalogLabel,
        loading: () => state().loading,
        project: () => null,
        error: () => state().error,
        linkLibrary: commands.linkLibrary,
        toggleFavorite: commands.favorite,
        renameInCatalog: commands.rename,
        locateProject: commands.locate,
        ensureScaffoldCatalog: commands.prepareCreate
      }
    }
  } as unknown as LibraryDependencies
  const view = render(() => <ProjectLibrary session={session} />)
  cleanup.push(view.unmount)
  flush()
  return {
    view,
    commands,
    update: live.update
  }
}
/** A button on the welcome screen and a row in the Library. */
const newProject = (f: ReturnType<typeof fixture>) =>
  f.view.queryByRole('menuitem', { name: 'New project' }) ??
  f.view.getByRole('button', { name: /^New project/ })
describe('native project library', () => {
  it('opens a project and removes it from the favorites', () => {
    const f = fixture({
      ...snapshot(),
      projects: [project('One', 2), { ...project('Two', 1), favorite: true }]
    })
    fireEvent.click(f.view.getByRole('button', { name: 'Open Two' }))
    expect(f.commands.openRecent).toHaveBeenCalledWith('Two')
    fireEvent.click(f.view.getByRole('button', { name: 'Remove from favorites' }))
    expect(f.commands.favorite).toHaveBeenCalledWith('Two')
  })
  it('keeps folder capabilities honest and cancels an unresolved global creation request on disposal', async () => {
    let resolve!: () => void
    const promise = new Promise<void>(done => {
      resolve = done
    })
    const prepare = vi.fn(async () => {
      await promise
      return testScaffoldCatalog
    })
    const initial = snapshot()
    initial.hub = { ...initial.hub, canOpenFolder: false, canUseNative: false }
    const f = fixture(initial, { prepareCreate: prepare })
    expect(f.view.getByRole('button', { name: /^Link a projects folder/ })).toBeTruthy()
    expect(f.view.queryByRole('button', { name: /^Open folder/ })).toBeNull()
    f.update({ ...initial, createRequest: 1 })
    expect(prepare).toHaveBeenCalledOnce()
    f.view.unmount()
    resolve()
    await Promise.resolve()
    flush()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(f.commands.consumeCreateRequest).not.toHaveBeenCalled()
  })
  it('creates the keyboard-selected preset in the selected linked library after releasing modal focus', async () => {
    const initial = snapshot()
    initial.libraries = [
      {
        id: 'personal',
        name: 'Personal projects',
        locationKey: '/home/demo/personal',
        permission: 'granted',
        createdAt: 1,
        lastUsedAt: 1
      },
      {
        id: 'studio',
        name: 'Studio projects',
        locationKey: '/home/demo/studio',
        permission: 'granted',
        createdAt: 1,
        lastUsedAt: 1
      }
    ]
    const f = fixture(initial)
    fireEvent.click(newProject(f))
    flush()
    const dialog = await screen.findByRole('dialog', { name: 'New project' })
    const input = within(dialog).getByRole('textbox', { name: /Project name/ })
    fireEvent.input(input, { target: { value: 'Native resources' } })
    flush()
    const presets = within(dialog).getByRole('radiogroup', { name: 'Project type' })
    const addon = within(presets).getByRole('radio', { name: 'Add-on' })
    addon.focus()
    fireEvent.keyDown(addon, { key: 'ArrowRight' })
    flush()
    const resources = within(presets).getByRole('radio', { name: 'Resource pack' })
    expect(resources.getAttribute('aria-checked')).toBe('true')
    expect(document.activeElement).toBe(resources)
    const storage = within(dialog).getByRole('radiogroup', { name: 'Project storage' })
    const workspace = within(storage).getByRole('radio', { name: 'Salp workspace' })
    workspace.focus()
    fireEvent.keyDown(workspace, { key: 'ArrowUp' })
    flush()
    const studio = within(storage).getByRole('radio', { name: 'Studio projects' })
    expect(studio.getAttribute('aria-checked')).toBe('true')
    expect(
      within(storage).getByRole('radio', { name: 'Personal projects' }).getAttribute('aria-checked')
    ).toBe('false')
    expect(document.activeElement).toBe(studio)
    const create = within(dialog).getByRole('button', { name: 'Create project' })
    fireEvent.click(create)
    flush()
    await waitFor(() => expect(f.commands.create).toHaveBeenCalledOnce())
    expect(f.commands.create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Native resources',
        destination: 'library',
        libraryId: 'studio',
        packTypes: ['resourcePack']
      })
    )
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })
  it('hands off rename after the project menu closes and never offers deleting native files', async () => {
    const entry = {
      ...project('Desktop', 1),
      origin: 'native' as const,
      locationKey: '/home/demo/project'
    }
    const f = fixture({ ...snapshot(), projects: [entry] })
    fireEvent.pointerDown(f.view.getByRole('button', { name: 'More actions for Desktop' }), {
      button: 0,
      pointerType: 'mouse'
    })
    flush()
    expect(screen.queryByRole('menuitem', { name: 'Delete project files' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'Locate folder…' })).toBeNull()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename…' }))
    flush()
    const dialog = await screen.findByRole('dialog', { name: 'Rename project' })
    const input = within(dialog).getByRole('textbox', { name: 'Project name' })
    fireEvent.input(input, { target: { value: 'Changed' } })
    flush()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Rename' }))
    flush()
    await waitFor(() => expect(f.commands.rename).toHaveBeenCalledWith('Desktop', 'Changed'))
  })

  it('offers locating the folder only for a missing standalone native project', async () => {
    const entry = {
      ...project('Moved', 1),
      origin: 'native' as const,
      locationKey: '/home/demo/moved',
      permission: 'missing' as const,
      valid: false
    }
    const f = fixture({ ...snapshot(), projects: [entry] })
    expect(f.view.getByText('Missing')).toBeTruthy()
    fireEvent.pointerDown(f.view.getByRole('button', { name: 'More actions for Moved' }), {
      button: 0,
      pointerType: 'mouse'
    })
    flush()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Locate folder…' }))
    flush()
    await waitFor(() => expect(f.commands.locate).toHaveBeenCalledWith('Moved'))
  })
})

it('protects a dirty project draft when the window is cancelled', async () => {
  const f = fixture()
  fireEvent.click(newProject(f))
  flush()
  const dialog = await screen.findByRole('dialog', { name: 'New project' })
  const input = within(dialog).getByRole('textbox', { name: /Project name/ }) as HTMLInputElement
  input.focus()
  fireEvent.input(input, { target: { value: 'Keep this project draft' } })
  flush()
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
  flush()
  const discard = await screen.findByRole('alertdialog', { name: 'Discard your changes?' })
  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /^Discard changes$/ }))
  )
  fireEvent.click(within(discard).getByRole('button', { name: 'Cancel' }))
  flush()
  await waitFor(() =>
    expect(screen.queryByRole('alertdialog', { name: 'Discard your changes?' })).toBeNull()
  )
  await waitFor(() => expect(document.activeElement).toBe(input))
  flush()
  expect(input.value).toBe('Keep this project draft')
  expect(input.isConnected).toBe(true)
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
  flush()
  fireEvent.click(await screen.findByRole('button', { name: 'Discard changes' }))
  flush()
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(f.commands.create).not.toHaveBeenCalled()
})

it('defers a global creation request while busy and prepares it when the operation finishes', async () => {
  const initial = { ...snapshot(), loading: true, createRequest: 1 }
  const f = fixture(initial)
  expect(f.commands.prepareCreate).not.toHaveBeenCalled()
  expect(screen.queryByRole('dialog')).toBeNull()
  f.update({ ...initial, loading: false })
  await screen.findByRole('dialog', { name: 'New project' })
  expect(f.commands.prepareCreate).toHaveBeenCalledOnce()
  expect(f.commands.consumeCreateRequest).toHaveBeenCalledExactlyOnceWith(1)
})

it('ignores withdrawn creation requests and admits only the latest metadata result', async () => {
  const requests: Array<{ resolve: (value: typeof testScaffoldCatalog) => void }> = []
  const initial = snapshot()
  const f = fixture(initial, {
    prepareCreate: vi.fn(() => new Promise(resolve => requests.push({ resolve })))
  })
  expect(f.commands.prepareCreate).not.toHaveBeenCalled()
  f.update({ ...initial, createRequest: 1 })
  f.update({ ...initial, createRequest: 2 })
  requests[0]!.resolve(testScaffoldCatalog)
  await Promise.resolve()
  flush()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(f.commands.consumeCreateRequest).not.toHaveBeenCalled()
  f.update({ ...initial, createRequest: 0 })
  requests[1]!.resolve(testScaffoldCatalog)
  await Promise.resolve()
  flush()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(f.commands.consumeCreateRequest).not.toHaveBeenCalled()
  f.update({ ...initial, createRequest: 3 })
  requests[2]!.resolve(testScaffoldCatalog)
  await screen.findByRole('dialog', { name: 'New project' })
  expect(f.commands.consumeCreateRequest).toHaveBeenCalledExactlyOnceWith(3)
})

it('leaves workspace errors to the toast', () => {
  const f = fixture({ ...snapshot(), projects: [project('Saved', 1)], error: 'Folder deleted' })
  expect(screen.queryByText('Folder deleted')).toBeNull()
  expect(f.view.getByRole('button', { name: 'Open Saved' })).toBeTruthy()
})

it('shows a toast when the browser cannot open a dropped folder', async () => {
  cleanup.push(() => useToast().clear())
  fixture()
  fireEvent.drop(screen.getByRole('main'), {
    dataTransfer: {
      items: [{ kind: 'file', webkitGetAsEntry: () => ({ isDirectory: true }) }]
    }
  })
  await waitFor(() =>
    expect(useToast().snapshot()).toMatchObject([{ title: 'Could not open the folder' }])
  )
})

it('permits a new global creation request after preparation failed', async () => {
  const initial = { ...snapshot(), createRequest: 1 }
  const prepare = vi
    .fn()
    .mockRejectedValueOnce(new Error('Catalog unavailable'))
    .mockResolvedValueOnce(testScaffoldCatalog)
  const f = fixture(initial, { prepareCreate: prepare })
  await Promise.allSettled([prepare.mock.results[0]!.value])
  flush()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(f.commands.consumeCreateRequest).not.toHaveBeenCalled()
  f.update({ ...initial, createRequest: 2 })
  await screen.findByRole('dialog', { name: 'New project' })
  expect(f.commands.consumeCreateRequest).toHaveBeenCalledExactlyOnceWith(2)
})

it.each([
  { catalogBusy: true, catalogLabel: 'Loading saved projects…' },
  { catalogBusy: true, catalogLabel: 'Checking project folders…' }
] as const)(
  'retains saved projects during $catalogLabel and waits for discovery before showing the welcome',
  flags => {
    const initial = { ...snapshot(), ...flags }
    const f = fixture(initial)
    expect(screen.queryByRole('heading', { name: 'Welcome to Salp' })).toBeNull()
    expect(screen.getByText(flags.catalogLabel)).toBeTruthy()
    f.update({ ...initial, projects: [project('Saved', 1)] })
    fireEvent.click(screen.getByRole('button', { name: 'Open Saved' }))
    expect(f.commands.openRecent).toHaveBeenCalledExactlyOnceWith('Saved')
    f.update(snapshot())
    expect(screen.getByRole('heading', { name: 'Welcome to Salp' })).toBeTruthy()
    expect(f.commands.prepareCreate).not.toHaveBeenCalled()
  }
)

it('shows a linked folder in the Library even while it is empty', () => {
  const initial = snapshot()
  const f = fixture(initial)
  const linked: Snapshot = {
    ...initial,
    libraries: [
      {
        id: 'addons',
        name: 'My add-ons',
        locationKey: '/home/demo/addons',
        permission: 'granted',
        createdAt: 1,
        lastUsedAt: 1
      }
    ]
  }
  f.update(linked)
  expect(screen.queryByRole('heading', { name: 'Welcome to Salp' })).toBeNull()
  expect(screen.getByText('Projects in My add-ons show up here.')).toBeTruthy()
  fireEvent.click(screen.getByRole('menuitem', { name: 'My add-ons' }))
  flush()
  const unlink = screen.getByRole('menuitem', { name: 'Unlink folder…' })
  expect(unlink.textContent).toContain('~/addons')
  f.update({
    ...linked,
    projects: [
      { ...project('Ruby', 1), origin: 'fsa-library', libraryId: 'addons' },
      project('Own', 2)
    ]
  })
  const row = (name: string) => screen.getByRole('button', { name }).closest('article')!
  expect(within(row('Open Ruby')).getByText('My add-ons')).toBeTruthy()
  expect(within(row('Open Own')).queryByText('My add-ons')).toBeNull()
})

it('lists the favorites and then the rest, each with the last opened first', () => {
  fixture({
    ...snapshot(),
    projects: [
      project('Old', 1),
      { ...project('Starred', 2), favorite: true },
      project('Newer', 3),
      { ...project('Starred last', 4), favorite: true }
    ]
  })
  const rows = screen.getAllByRole('button', { name: /^Open \w/ })
  expect(rows.map(row => row.getAttribute('aria-label'))).toEqual([
    'Open Starred last',
    'Open Starred',
    'Open Newer',
    'Open Old'
  ])
  const favorites = within(screen.getByRole('region', { name: 'Favorites' }))
  expect(favorites.getAllByRole('article')).toHaveLength(2)
})

it('sets the default editors from the welcome screen', () => {
  fixture()
  cleanup.push(() => resetPreference('editorWorkflow'))
  expect(screen.getByRole('radio', { name: 'Hybrid' }).getAttribute('aria-checked')).toBe('true')
  fireEvent.click(screen.getByRole('radio', { name: 'Code' }))
  flush()
  expect(preferenceSnapshot().editorWorkflow).toBe('coder')
  expect(screen.getByText(/^Text editors for every file/)).toBeTruthy()
})

async function openNewProject(f: ReturnType<typeof fixture>) {
  fireEvent.click(newProject(f))
  flush()
  const dialog = await screen.findByRole('dialog', { name: 'New project' })
  const name = () =>
    within(dialog).getByRole('textbox', { name: /Project name/ }) as HTMLInputElement
  const type = (value: string) => {
    fireEvent.input(name(), { target: { value } })
    flush()
  }
  const create = () =>
    within(dialog).getByRole('button', { name: /Create project|Creating…/ }) as HTMLButtonElement
  return { dialog, name, type, create }
}

it('stays open while creating and keeps the draft when creation fails', async () => {
  let finish!: (result: CreateProjectResult) => void
  const create = vi.fn(
    () =>
      new Promise<CreateProjectResult>(resolve => {
        finish = resolve
      })
  )
  const f = fixture(snapshot(), { create })
  const view = await openNewProject(f)
  view.type('Ruby Tools')
  fireEvent.click(view.create())
  flush()
  expect(create).toHaveBeenCalledOnce()
  expect(screen.getByRole('dialog', { name: 'New project' })).toBeTruthy()
  await waitFor(() => expect(view.create().getAttribute('aria-busy')).toBe('true'))
  expect(view.name().closest('fieldset')?.disabled).toBe(true)
  finish({ kind: 'failed', message: 'Storage is full' })
  await waitFor(() => {
    flush()
    expect(within(view.dialog).getByText('Storage is full')).toBeTruthy()
  })
  expect(within(view.dialog).getByText('Could not create the project')).toBeTruthy()
  expect(view.name().value).toBe('Ruby Tools')
  expect(view.name().closest('fieldset')?.disabled).toBe(false)
  // Editing clears the stale error; a cancelled picker leaves the window as it was.
  view.type('Ruby Tools 2')
  expect(within(view.dialog).queryByText('Storage is full')).toBeNull()
  create.mockResolvedValueOnce({ kind: 'cancelled' })
  fireEvent.click(view.create())
  await waitFor(() => expect(create).toHaveBeenCalledTimes(2))
  flush()
  expect(screen.getByRole('dialog', { name: 'New project' })).toBeTruthy()
})

it('refuses a name taken in the chosen place, whatever its case', async () => {
  const initial = snapshot()
  initial.projects = [project('Ruby', 1)]
  initial.libraries = [
    {
      id: 'studio',
      name: 'Studio projects',
      locationKey: '/home/demo/studio',
      permission: 'granted',
      createdAt: 1,
      lastUsedAt: 1
    }
  ]
  const f = fixture(initial)
  const view = await openNewProject(f)
  view.type('ruby')
  expect(within(view.dialog).getByText(/already exists here/)).toBeTruthy()
  fireEvent.click(view.create())
  flush()
  expect(f.commands.create).not.toHaveBeenCalled()
  const storage = within(view.dialog).getByRole('radiogroup', { name: 'Project storage' })
  fireEvent.click(within(storage).getByRole('radio', { name: 'Studio projects' }))
  flush()
  expect(within(view.dialog).queryByText(/already exists here/)).toBeNull()
})

it('shows the namespace under the name and refuses a reserved one', async () => {
  const f = fixture()
  const view = await openNewProject(f)
  view.type('Ruby Tools')
  expect(within(view.dialog).getByText('ruby_tools:')).toBeTruthy()
  view.type('Minecraft')
  expect(within(view.dialog).getByText(/"minecraft" is reserved by Minecraft/)).toBeTruthy()
  fireEvent.click(view.create())
  flush()
  expect(f.commands.create).not.toHaveBeenCalled()
})

it('opens More options and names the problem when a hidden field blocks Create', async () => {
  const f = fixture()
  const view = await openNewProject(f)
  view.type('Ruby Tools')
  const more = within(view.dialog).getByRole('button', { name: /More options/ })
  fireEvent.click(more)
  flush()
  const namespace = within(view.dialog).getByRole('textbox', { name: /Namespace/ })
  fireEvent.input(namespace, { target: { value: 'minecraft' } })
  flush()
  fireEvent.click(more)
  flush()
  expect(more.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(view.create())
  flush()
  expect(more.getAttribute('aria-expanded')).toBe('true')
  expect(within(view.dialog).getByText('Check the namespace in More options.')).toBeTruthy()
  expect(f.commands.create).not.toHaveBeenCalled()
})

it('waits for a late catalog and then fills its defaults', async () => {
  const initial = { ...snapshot(), catalog: null }
  const f = fixture(initial)
  const view = await openNewProject(f)
  expect(within(view.dialog).getByText('Loading project options…')).toBeTruthy()
  expect(view.create().disabled).toBe(true)
  f.update({ ...initial, catalog: testScaffoldCatalog })
  view.type('Late')
  fireEvent.click(view.create())
  await waitFor(() =>
    expect(f.commands.create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Late',
        targetVersion: '1.21.50',
        packTypes: ['behaviorPack', 'resourcePack']
      })
    )
  )
})

it.each([
  ['granted', false],
  ['missing', false],
  ['missing', true]
] as const)(
  'offers catalog-only removal for browser storage only when missing (%s, busy %s)',
  (permission, catalogBusy) => {
    const entry = { ...project('Ruby', 1), permission, valid: permission === 'granted' }
    const f = fixture({ ...snapshot(), projects: [entry], catalogBusy })
    fireEvent.pointerDown(f.view.getByRole('button', { name: 'More actions for Ruby' }), {
      button: 0,
      pointerType: 'mouse'
    })
    flush()
    expect(screen.getByRole('menuitem', { name: 'Delete project files' })).toBeTruthy()
    expect(!!screen.queryByRole('menuitem', { name: 'Remove from library' })).toBe(
      permission === 'missing' && !catalogBusy
    )
  }
)

it('asks before leaving a dirty draft to link a projects folder', async () => {
  const f = fixture()
  const view = await openNewProject(f)
  view.type('Keep this draft')
  fireEvent.click(within(view.dialog).getByRole('button', { name: 'Link another projects folder' }))
  flush()
  const prompt = screen.getByRole('alertdialog', { name: 'Discard your changes?' })
  fireEvent.click(within(prompt).getByRole('button', { name: 'Cancel' }))
  flush()
  expect(view.name().value).toBe('Keep this draft')
  expect(f.commands.linkLibrary).not.toHaveBeenCalled()
})

async function iconPicker(f: ReturnType<typeof fixture>) {
  const view = await openNewProject(f)
  view.type('Ruby Tools')
  fireEvent.click(within(view.dialog).getByRole('button', { name: /More options/ }))
  flush()
  const choose = (file: File) => {
    const input = view.dialog.querySelector<HTMLInputElement>('input[type=file]')!
    Object.defineProperty(input, 'files', { value: [file], configurable: true })
    fireEvent.change(input)
    flush()
  }
  return { ...view, choose }
}

function pendingIcon(name: string) {
  const file = new File([], name, { type: 'image/png' })
  let finish!: () => void
  const read = new Promise<ArrayBuffer>(resolve => {
    finish = () => resolve(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0]).buffer)
  })
  Object.defineProperty(file, 'arrayBuffer', { value: () => read })
  return { file, finish }
}

it('waits for the chosen icon before creating the project', async () => {
  const f = fixture()
  const view = await iconPicker(f)
  const icon = pendingIcon('ruby.png')
  view.choose(icon.file)
  fireEvent.click(view.create())
  flush()
  expect(f.commands.create).not.toHaveBeenCalled()
  icon.finish()
  await within(view.dialog).findByText('ruby.png')
  fireEvent.click(view.create())
  await waitFor(() =>
    expect(f.commands.create).toHaveBeenCalledWith(
      expect.objectContaining({ icon: expect.objectContaining({ name: 'ruby.png' }) })
    )
  )
})

it('ignores a previous icon when reads finish out of order', async () => {
  const f = fixture()
  const view = await iconPicker(f)
  const first = pendingIcon('first.png')
  const last = pendingIcon('last.png')
  view.choose(first.file)
  view.choose(last.file)
  last.finish()
  await within(view.dialog).findByText('last.png')
  first.finish()
  await Promise.resolve()
  flush()
  expect(within(view.dialog).queryByText('first.png')).toBeNull()
  expect(within(view.dialog).getByText('last.png')).toBeTruthy()
})

it('lets the user create without an icon after rejecting an oversized PNG', async () => {
  const f = fixture()
  const view = await iconPicker(f)
  view.choose(new File([new Uint8Array(1024 * 1024 + 1)], 'large.png', { type: 'image/png' }))
  expect(within(view.dialog).getByText(/large.png is larger/)).toBeTruthy()
  fireEvent.click(view.create())
  flush()
  expect(f.commands.create).toHaveBeenCalledWith(expect.objectContaining({ icon: undefined }))
})

it('ignores a pending icon read after discarding its draft', async () => {
  const f = fixture()
  const view = await iconPicker(f)
  const icon = pendingIcon('old.png')
  view.choose(icon.file)
  fireEvent.click(within(view.dialog).getByRole('button', { name: 'Cancel' }))
  flush()
  fireEvent.click(await screen.findByRole('button', { name: 'Discard changes' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  const fresh = await iconPicker(f)
  icon.finish()
  await Promise.resolve()
  flush()
  expect(within(fresh.dialog).queryByText('old.png')).toBeNull()
  fireEvent.click(fresh.create())
  expect(f.commands.create).toHaveBeenCalledWith(expect.objectContaining({ icon: undefined }))
})

it.each(['rediscovered', 'checking', 'missing'])(
  'rechecks a missing browser folder when confirming catalog removal (%s)',
  async status => {
    const entry = project('Ruby', 1)
    const f = fixture({
      ...snapshot(),
      projects: [{ ...entry, permission: 'missing', valid: false }]
    })
    fireEvent.pointerDown(f.view.getByRole('button', { name: 'More actions for Ruby' }), {
      button: 0,
      pointerType: 'mouse'
    })
    flush()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove from library' }))
    const confirm = await screen.findByRole('button', { name: 'Remove' })
    if (status === 'rediscovered') f.update({ ...snapshot(), projects: [entry] })
    if (status === 'checking')
      f.update({
        ...snapshot(),
        catalogBusy: true,
        projects: [{ ...entry, permission: 'missing', valid: false }]
      })
    fireEvent.click(confirm)
    flush()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    if (status !== 'missing') expect(f.commands.remove).not.toHaveBeenCalled()
    else await waitFor(() => expect(f.commands.remove).toHaveBeenCalledWith('Ruby', false))
  }
)

it.each(['destination', 'pending icon'])(
  'protects a draft with only a changed %s when linking',
  async change => {
    const initial = snapshot()
    initial.libraries = [
      {
        id: 'studio',
        name: 'Studio projects',
        locationKey: '/tmp/studio',
        permission: 'granted',
        createdAt: 1,
        lastUsedAt: 1
      }
    ]
    const f = fixture(initial)
    const view = await iconPicker(f)
    view.type('')
    if (change === 'destination') {
      fireEvent.click(within(view.dialog).getByRole('radio', { name: 'Studio projects' }))
      flush()
    } else view.choose(pendingIcon('draft.png').file)
    fireEvent.click(
      within(view.dialog).getByRole('button', { name: 'Link another projects folder' })
    )
    flush()
    expect(screen.queryByRole('alertdialog', { name: 'Discard your changes?' })).toBeTruthy()
    expect(f.commands.linkLibrary).not.toHaveBeenCalled()
  }
)
