import { createMemo, createSignal } from '@solidjs/signals'
import { writeClipboardText } from '@salplabs/ui'
import type { GitFileStatus } from '@salplabs/ide-runtime/protocol'
import { useSourceControl } from './useSourceControl'
import { gitDecorationFor } from '~/workbench/explorer/fileTree'
import { resolveDirectoryIcon } from '~/project/packAppearance'
import { browserStorage, readStored, writeStored } from '~/shared/persistentStorage'
import { buildScmRows, scmEntriesUnder, type ScmRow } from './scmRows'
import type { SourceControlHost } from './sourceControlHost'
import { usePanelOwner, type PanelDependencies } from '~/shell/sidebar/owner'
import { createPublish, type Publish } from './publish'

type ViewMode = 'list' | 'tree'

const VIEW_MODE_KEY = 'salp.scm.viewMode'

export type SourceControl = ReturnType<typeof createSourceControl>

/** What the Source Control view reads and does: Git's own signals and commands, and its rows. */
export function createSourceControl(options: PanelDependencies<SourceControlHost>) {
  const owner = usePanelOwner(options)
  const { host } = options
  const git = useSourceControl(host, options.toast)
  const revision = owner.revision

  const [viewMode, showAs] = createSignal<ViewMode>(
    readStored(browserStorage(), VIEW_MODE_KEY) === 'tree' ? 'tree' : 'list'
  )
  // Another project starts over with these.
  const [collapsed, setCollapsed] = createSignal(() => (revision(), new Set<string>()))
  const [publishing, setPublishing] = createSignal<Publish | null>(() => (revision(), null))

  const rows = createMemo(() =>
    buildScmRows(git.groups(), { mode: viewMode(), collapsed: collapsed() })
  )
  const findRow = (key: string | null) => rows().find(row => row.key === key)
  const entries = (row: ScmRow) =>
    row.type === 'file'
      ? [row.entry]
      : row.type === 'group'
        ? git.groups()[row.group]
        : scmEntriesUnder(git.groups()[row.group], row.path)
  const targets = (keys: readonly string[]) => [
    ...new Map(
      rows()
        .filter(row => keys.includes(row.key))
        .flatMap(entries)
        .map(entry => [entry.path, entry])
    ).values()
  ]

  function setViewMode(mode: ViewMode) {
    showAs(mode)
    writeStored(browserStorage(), VIEW_MODE_KEY, mode)
  }
  const toggle = (key: string) =>
    setCollapsed(collapsed => {
      const next = new Set(collapsed)
      if (!next.delete(key)) next.add(key)
      return next
    })

  function open(key: string) {
    const row = findRow(key)
    if (!row) return
    if (row.type !== 'file') toggle(key)
    else if (row.entry.directory) host.revealInExplorer(row.entry.path.replace(/\/$/, ''))
    else owner.run(() => git.openChange(row.entry, row.group === 'staged'))
  }
  const openFile = (path: string) => owner.run(() => host.openFile(path, { preview: false }))

  /** Stages the rows, or unstages those that already are; the first decides which. */
  function stageRows(keys: readonly string[]) {
    const group = rows().find(row => row.key === keys[0])?.group
    if (!group) return
    const paths = targets(
      rows()
        .filter(row => keys.includes(row.key) && row.group === group)
        .map(row => row.key)
    ).map(entry => entry.path)
    void (group === 'staged' ? git.unstage(paths) : git.stage(paths))
  }

  function requestDiscard(files: readonly GitFileStatus[]) {
    if (!files.length || git.busy()) return
    const untracked = files.filter(entry => entry.untracked).length
    owner.confirm({
      title: 'Discard changes?',
      danger: true,
      description: `${files.length} files will be reverted${untracked ? `; ${untracked} untracked files will be deleted` : ''}. This cannot be undone.`,
      confirmLabel: 'Discard',
      run: () => git.discard(files)
    })
  }
  function requestAbort() {
    const status = git.status()
    if (!status?.rebaseInProgress && !status?.mergeInProgress) return
    owner.confirm({
      danger: true,
      title: `Abort ${status.rebaseInProgress ? 'rebase' : 'merge'}?`,
      description: 'The operation will be aborted and its worktree changes reset.',
      confirmLabel: 'Abort',
      run: git.abortSequence
    })
  }

  const unpublished = () => {
    const status = git.status()
    return !!status?.branch && !status.detached && !status.upstream
  }
  function publishBranch() {
    if (!unpublished() || git.busy()) return
    const publish: Publish = createPublish(git, owner.capture().current, () =>
      setPublishing(current => (current === publish ? null : current))
    )
    setPublishing(publish)
  }

  const historyMenu = (hash: string | null) => {
    const entry = git.history().find(entry => entry.hash === hash)
    if (!entry) return owner.menu([])
    return owner.menu([
      [
        { label: 'Copy Commit ID', icon: 'hash', run: () => writeClipboardText(entry.hash) },
        {
          label: 'Copy Commit Message',
          icon: 'copy',
          run: () => writeClipboardText(entry.subject)
        }
      ]
    ])
  }
  function rowMenu(key: string | null, selected: readonly string[]) {
    const row = findRow(key)
    if (!row) return owner.menu([])
    const selection = selected.includes(row.key)
      ? rows()
          .filter(item => selected.includes(item.key) && item.group === row.group)
          .map(item => item.key)
      : [row.key]
    const file = row.type === 'file' ? row.entry : null
    return owner.menu([
      ...(file && !file.directory
        ? [
            [
              { label: 'Open Changes', icon: 'git-compare', run: () => open(row.key) },
              {
                label: 'Open File',
                icon: 'file',
                disabled: gitDecorationFor(file).tone === 'deleted',
                run: () => host.openFile(file.path, { preview: false })
              },
              {
                label: 'Open File to the Side',
                icon: 'columns-2',
                disabled: gitDecorationFor(file).tone === 'deleted',
                run: () => host.openFile(file.path, { preview: false, side: true })
              }
            ]
          ]
        : []),
      [
        {
          label:
            row.group === 'staged'
              ? 'Unstage Changes'
              : row.group === 'merge'
                ? 'Mark as Resolved (Stage)'
                : 'Stage Changes',
          icon: row.group === 'staged' ? 'minus' : 'plus',
          disabled: git.busy(),
          run: () => stageRows(selection)
        },
        ...(row.group === 'changes'
          ? [
              {
                label: 'Discard Changes…',
                icon: 'undo-2',
                danger: true,
                disabled: git.busy(),
                run: () => requestDiscard(targets(selection))
              }
            ]
          : [])
      ],
      ...(file
        ? [
            [
              {
                label: 'Reveal in Explorer',
                icon: 'locate-fixed',
                run: () => host.revealInExplorer(file.path)
              },
              {
                label: 'Copy Relative Path',
                icon: 'link',
                run: () => writeClipboardText(file.path)
              }
            ]
          ]
        : [])
    ])
  }

  return {
    ...git,
    // A branch without a remote asks where to publish it first.
    push: () => (unpublished() ? publishBranch() : git.push()),
    sync: () => (unpublished() ? publishBranch() : git.sync()),
    publishBranch,
    publishing,
    hasGit: () => !!host.git,
    revision,
    rows,
    icon: (path: string, folder: boolean, expanded = false) =>
      folder ? resolveDirectoryIcon(path, expanded, host.packRoots) : host.resolveFileIcon(path),
    viewMode,
    setViewMode,
    toggle,
    open,
    openFile,
    stageRows,
    requestDiscard,
    discardRows: (keys: readonly string[]) => requestDiscard(targets(keys)),
    requestAbort,
    confirmation: owner.confirmation,
    settle: owner.settle,
    historyMenu,
    rowMenu
  }
}
