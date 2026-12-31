import { createSignal } from 'solid-js'
import type { FileTreeEntry } from '../app/utils/fileTree'
import type { Explorer } from '../solid/runtime/explorer'
import { testModel } from '../solid/testState'

/** The values of a model's accessors. */
type Values<Model> = {
  [
    Key in keyof Model as Model[Key] extends () => unknown ? Key : never
  ]?: Model[Key] extends () => infer Value ? Value : never
}
type Part = 'filter' | 'input' | 'deletion' | 'trash' | 'openEditors'
export type ExplorerValues = Omit<Values<Explorer>, 'focused' | 'selection'> & {
  [Key in Part]?: Values<Explorer[Key]>
} & {
  savedGroups?: Values<NonNullable<Explorer['savedGroups']>>
  icons?: Readonly<Record<string, ReturnType<Explorer['resolveIcon']>>>
}
type Actions = { [Key in keyof Explorer]?: Partial<Explorer[Key]> }

const NO_DELETION = {
  open: false,
  targets: [],
  pending: false,
  connected: [],
  selectedConnectedPaths: new Set<string>(),
  loading: false,
  error: null
}

/** An open project with these values, in place of one without any files. Call it in an owner. */
export function testExplorer(values: () => ExplorerValues, actions: Actions = {}): Explorer {
  const [focused, setFocused] = createSignal<string | null>(null)
  const [selection, setSelection] = createSignal<readonly string[]>([])
  const part = (key: Part | 'savedGroups', initial: object) =>
    testModel(() => ({ ...initial, ...values()[key] }), actions[key] as object)
  return testModel<Explorer>(
    () => ({
      projectName: 'Test project',
      hasProject: true,
      rows: [],
      packs: [],
      loading: false,
      pending: false,
      error: null,
      activePaths: {},
      dirtyPaths: {},
      agentPaths: {},
      decorations: {
        cut: null,
        problems: new Map(),
        git: { files: new Map(), directories: new Map(), untrackedRoots: [] },
        unused: new Map()
      },
      revealRequest: null,
      ...values()
    }),
    {
      setOwnsEdit() {},
      endDrag() {},
      menu: () => [],
      ...actions,
      focused,
      setFocused,
      selection,
      setSelection,
      resolveIcon: (path: string, kind: FileTreeEntry['kind']) =>
        values().icons?.[path] ?? { icon: kind === 'directory' ? 'folder' : 'file' },
      filter: part('filter', { query: '', active: false, loading: false, count: 0 }),
      input: part('input', { creating: null, renaming: null, value: '', message: null }),
      deletion: part('deletion', { dialog: NO_DELETION }),
      trash: part('trash', { open: false, entries: [], error: null, retentionDays: 0 }),
      openEditors: part('openEditors', {
        rows: [],
        any: false,
        dirtyCount: 0,
        focused: null,
        selection: []
      }),
      savedGroups: part('savedGroups', {
        list: [],
        loading: false,
        error: null,
        renaming: null,
        focused: null,
        selection: []
      })
    },
    [
      'activePaths',
      'dirtyPaths',
      'agentPaths',
      'featureGroups',
      'vanillaImport',
      'duplicateFeature'
    ]
  )
}
