import { createEffect, createMemo, createSignal, runWithOwner } from '@solidjs/signals'

import { resolveDirectoryIcon } from '~/utils/packAppearance'
import type {
  GitFileStatus,
  GitPublishPlan,
  GitPublishRemote
} from '@salpland/ide-runtime/protocol'
import { useSourceControl } from '~/components/sidebar/views/scm/useSourceControl'
import { buildScmRows, scmEntriesUnder, type ScmRow } from '~/utils/scmRows'
import { gitDecorationFor } from '~/utils/fileTree'
import { browserStorage, readStored, writeStored } from '~/utils/persistentStorage'
import type {
  ScmPublishState,
  SourceControlPanelCommands,
  SourceControlPanelSnapshot,
  ScmAction
} from '../../panels/contracts'
import { usePanelOwner, type PanelDependencies } from './owner'
import { writeClipboardText } from '@salpland/ui'

export function useSourceControlPanel(options: PanelDependencies) {
  const owner = usePanelOwner(options)
  const host = options.host
  const scm = useSourceControl(host, options.toast)

  const draft = {
    viewMode:
      readStored(browserStorage(), 'salp.scm.viewMode') === 'tree'
        ? 'tree'
        : ('list' as 'list' | 'tree'),
    collapsed: new Set<string>(),
    discard: null as {
      token: number
      entries: GitFileStatus[]
      admission: ReturnType<typeof owner.capture>
    } | null,
    abort: null as { token: number; admission: ReturnType<typeof owner.capture> } | null,
    publish: null as (ScmPublishState & { admission: ReturnType<typeof owner.capture> }) | null
  }
  const [read, publish] = createSignal({ ...draft })
  const commit = (edit: (state: typeof draft) => void) => {
    edit(draft)
    runWithOwner(null, () => publish({ ...draft }))
  }
  const rows = createMemo(() =>
    buildScmRows(scm.groups(), { mode: read().viewMode, collapsed: read().collapsed })
  )
  let serial = 0

  {
    let initialized = false
    createEffect(
      () => owner.revision[0](),
      () => {
        if (!initialized) {
          initialized = true
          return
        }
        commit(state => {
          state.collapsed = new Set<string>()
        })

        commit(state => {
          state.discard = null
        })

        commit(state => {
          state.abort = null
        })

        commit(state => {
          state.publish = null
        })
      }
    )
  }
  const entries = (row: ScmRow) =>
    row.type === 'file'
      ? [row.entry]
      : row.type === 'group'
        ? [...scm.groups()[row.group]]
        : scmEntriesUnder(scm.groups()[row.group], row.path)
  const targets = (keys: readonly string[]) => [
    ...new Map(
      rows()
        .filter(row => keys.includes(row.key))
        .flatMap(entries)
        .map(entry => [entry.path, entry])
    ).values()
  ]
  const requestDiscard = (keys: readonly string[]) => {
    const selected = targets(keys)
    if (!selected.length || scm.busy[0]() || owner.disposed) return
    commit(state => {
      state.discard = { token: ++serial, entries: selected, admission: owner.capture() }
    })
  }
  const stage = (keys: readonly string[]) => {
    if (owner.disposed) return
    const group = rows().find(row => row.key === keys[0])?.group
    if (!group) return
    const selected = rows()
      .filter(row => keys.includes(row.key) && row.group === group)
      .map(row => row.key)
    const paths = targets(selected).map(entry => entry.path)
    owner.run(() => (group === 'staged' ? scm.unstage(paths) : scm.stage(paths)))
  }
  const toggle = (key: string) => {
    const next = new Set(draft.collapsed)

    if (next.has(key)) next.delete(key)
    else next.add(key)

    commit(state => {
      state.collapsed = next
    })
  }
  const currentPublish = (token: number) =>
    draft.publish?.token === token && draft.publish.admission.current() ? draft.publish : null
  const editPublish = (token: number, edit: (publish: ScmPublishState) => void) => {
    if (!currentPublish(token)) return
    commit(state => {
      state.publish = { ...state.publish!, error: null }
      edit(state.publish)
    })
  }
  // Keep the chosen remote across refreshes, including a new one Git kept after a
  // failed push; otherwise prefer `origin`, then the first. A chosen remote that
  // disappeared is not swapped for another: the form asks for it again instead.
  const adoptPlan = (publish: ScmPublishState, plan: GitPublishPlan) => {
    const names = plan.remotes.map(remote => remote.name)
    publish.plan = plan
    publish.loading = false
    if (publish.remote && !names.includes(publish.remote)) {
      publish.name = publish.remote
      publish.url = ''
      publish.remote = ''
      publish.reviewed = null
      return
    }
    if (!publish.remote && !plan.newRemote && names.includes(publish.name.trim()))
      publish.remote = publish.name.trim()
    if (publish.remote ? !names.includes(publish.remote) : !plan.newRemote)
      publish.remote = names.includes('origin') ? 'origin' : (names[0] ?? '')
    publish.reviewed = publish.remote ? null : plan.newRemote
  }
  const unpublished = () => {
    const status = scm.status()
    return !!status?.branch && !status.detached && !status.upstream
  }
  const openPublish = async () => {
    const status = scm.status()
    if (!status?.branch || status.detached || status.upstream || owner.disposed) return
    const token = ++serial
    commit(state => {
      state.publish = {
        token,
        admission: owner.capture(),
        loading: true,
        pending: false,
        plan: null,
        remote: '',
        name: 'origin',
        url: '',
        reviewed: null,
        error: null,
        stale: false
      }
    })
    try {
      const plan = await scm.publishPlan()
      editPublish(token, publish => adoptPlan(publish, plan))
    } catch (err) {
      editPublish(token, publish => {
        publish.loading = false
        publish.error = err instanceof Error ? err.message : String(err)
      })
    }
  }
  const actions: Record<ScmAction, () => unknown> = {
    refresh: scm.refresh,
    stageAll: () => scm.stage(scm.groups().changes.map(entry => entry.path)),
    unstageAll: () => scm.unstage(scm.groups().staged.map(entry => entry.path)),
    discardAll: () => {
      if (!scm.groups().changes.length) return
      commit(state => {
        state.discard = {
          token: ++serial,
          entries: [...scm.groups().changes],
          admission: owner.capture()
        }
      })
    },
    fetch: scm.fetch,
    pull: scm.pull,
    push: () => (unpublished() ? openPublish() : scm.push()),
    publish: openPublish,
    sync: () => (unpublished() ? openPublish() : scm.sync()),
    init: scm.init,
    continue: scm.continueSequence,
    requestAbort: () => {
      if (!scm.status()?.rebaseInProgress && !scm.status()?.mergeInProgress) return
      commit(state => {
        state.abort = { token: ++serial, admission: owner.capture() }
      })
    }
  }
  const commands: SourceControlPanelCommands = {
    act(action) {
      if (!owner.disposed && (!scm.busy[0]() || action === 'refresh')) owner.run(actions[action])
    },
    setMessage(value) {
      if (!owner.disposed) scm.setMessage(value)
    },
    setViewMode(value) {
      if (owner.disposed) return

      commit(state => {
        state.viewMode = value
      })

      writeStored(browserStorage(), 'salp.scm.viewMode', value)
    },
    commit(value) {
      if (!owner.disposed && scm.canCommit()) owner.run(() => scm.commit(value))
    },
    toggle,
    open(key) {
      const row = rows().find(row => row.key === key)

      if (!row || owner.disposed) return

      if (row.type !== 'file') toggle(key)
      else if (row.entry.directory) host.revealInExplorer(row.entry.path.replace(/\/$/, ''))
      else owner.run(() => scm.openChange(row.entry, row.group === 'staged'))
    },
    openFile(key) {
      const row = rows().find(row => row.key === key)
      if (
        !owner.disposed &&
        row?.type === 'file' &&
        !row.entry.directory &&
        gitDecorationFor(row.entry).tone !== 'deleted'
      )
        owner.run(() => host.openFile(row.entry.path, { preview: false }))
    },
    stage,
    requestDiscard,
    async settleDiscard(token, confirmed) {
      const pending = draft.discard

      if (!pending || pending.token !== token) return

      commit(state => {
        state.discard = null
      })

      if (confirmed && pending.admission.current()) await scm.discard(pending.entries)
    },
    async settleAbort(token, confirmed) {
      const pending = draft.abort

      if (!pending || pending.token !== token) return

      commit(state => {
        state.abort = null
      })

      if (confirmed && pending.admission.current()) await scm.abortSequence()
    },
    updatePublish(token, patch) {
      editPublish(token, publish => {
        if (publish.pending) return
        if (patch.remote !== undefined) publish.remote = patch.remote
        if (
          patch.remote === '' &&
          publish.plan?.remotes.some(remote => remote.name === publish.name.trim())
        )
          publish.name = ''
        if (patch.name !== undefined) publish.name = patch.name
        if (patch.url !== undefined) publish.url = patch.url
        if (patch.name !== undefined || patch.url !== undefined) publish.reviewed = null
      })
    },
    async reviewPublish(token) {
      const pending = currentPublish(token)
      if (!pending || pending.remote || pending.pending) return
      const newRemote = { name: pending.name.trim(), url: pending.url.trim() }
      editPublish(token, publish => {
        publish.loading = true
      })
      try {
        const plan = await scm.publishPlan(newRemote)
        const current = currentPublish(token)
        if (current?.name.trim() !== newRemote.name || current.url.trim() !== newRemote.url) {
          editPublish(token, publish => {
            publish.loading = false
          })
          return
        }
        editPublish(token, publish => {
          adoptPlan(publish, plan)
          publish.stale = false
        })
      } catch (err) {
        editPublish(token, publish => {
          publish.loading = false
          publish.error = err instanceof Error ? err.message : String(err)
        })
      }
    },
    async settlePublish(token, confirmed) {
      const pending = currentPublish(token)
      if (!pending || pending.pending) return
      if (!confirmed) {
        commit(state => {
          state.publish = null
        })
        return
      }
      const plan = pending.plan
      const target = pending.remote
        ? plan?.remotes.find(remote => remote.name === pending.remote)
        : pending.reviewed
      if (!plan || !target || pending.loading) return
      editPublish(token, publish => {
        publish.pending = true
      })
      const result = await scm.publish({
        remote: target.name,
        newRemoteUrl: pending.remote ? null : pending.url.trim(),
        pushUrls: target.pushUrls,
        branch: plan.branch,
        head: plan.head
      })
      if (!currentPublish(token)) return
      if (typeof result === 'boolean') {
        commit(state => {
          state.publish = null
        })
        return
      }
      editPublish(token, publish => {
        adoptPlan(publish, result)
        publish.pending = false
        publish.stale = true
      })
    },
    branch(action, name) {
      if (owner.disposed || scm.busy[0]() || !name.trim()) return
      if (
        action === 'delete' &&
        !scm.branches[0]().some(branch => branch.name === name && !branch.current)
      )
        return
      owner.run(() =>
        action === 'checkout'
          ? scm.checkout(name)
          : action === 'create'
            ? scm.createBranch(name.trim().replace(/\s+/g, '-'))
            : scm.deleteBranch(name)
      )
    },
    loadMore() {
      if (!owner.disposed) owner.run(scm.loadMoreHistory)
    },
    retryHistory() {
      if (!owner.disposed) owner.run(scm.retryHistory)
    },
    prepareMenu(key, selected) {
      if (key?.startsWith('history:')) {
        const entry = scm.history[0]().find(entry => entry.hash === key.slice('history:'.length))
        return owner.menu(
          entry
            ? [
                [
                  {
                    label: 'Copy Commit ID',
                    icon: 'hash',
                    run: () => writeClipboardText(entry.hash)
                  },
                  {
                    label: 'Copy Commit Message',
                    icon: 'copy',
                    run: () => writeClipboardText(entry.subject)
                  }
                ]
              ]
            : []
        )
      }
      const row = rows().find(row => row.key === key)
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
                { label: 'Open Changes', icon: 'git-compare', run: () => commands.open(row.key) },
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
            disabled: scm.busy[0](),
            run: () => stage(selection)
          },
          ...(row.group === 'changes'
            ? [
                {
                  label: 'Discard Changes…',
                  icon: 'undo-2',
                  danger: true,
                  disabled: scm.busy[0](),
                  run: () => requestDiscard(selection)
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
    },
    runMenu: owner.runMenu
  }
  const snapshot = createMemo<SourceControlPanelSnapshot>(() => {
    const status = scm.status(),
      discard = read().discard
    return {
      revision: owner.revision[0](),
      loading: scm.refreshing[0](),
      error: scm.error[0](),
      hasGit: !!host.git,
      icons: Object.fromEntries(
        rows().flatMap(row => {
          if (row.type === 'group') return []
          const path = row.type === 'file' ? row.entry.path.replace(/\/$/, '') : row.path
          const icon =
            row.type === 'folder' || row.entry.directory
              ? resolveDirectoryIcon(path, row.type === 'folder' && row.expanded, host.packRoots)
              : host.resolveFileIcon(path)
          return [[path, { ...icon }]]
        })
      ),
      supported: scm.supported(),
      busy: scm.busy[0](),
      status: status ? { ...status, entries: status.entries.map(entry => ({ ...entry })) } : null,
      rows: rows().map(row =>
        row.type === 'file' ? { ...row, entry: { ...row.entry } } : { ...row }
      ),
      history: scm.history[0]().map(entry => ({ ...entry })),
      branches: scm.branches[0]().map(branch => ({ ...branch })),
      historyLoading: scm.historyLoading[0](),
      historyError: scm.historyError[0](),
      historyHasMore: scm.historyHasMore[0](),
      message: scm.message[0](),
      canCommit: scm.canCommit(),
      viewMode: read().viewMode,
      discard: discard
        ? {
            token: discard.token,
            paths: discard.entries.map(entry => entry.path),
            untracked: discard.entries.filter(entry => entry.untracked).length
          }
        : null,
      abortToken: read().abort?.token ?? null,
      publish: publishSnapshot(read().publish)
    }
  })
  return { snapshot, commands }
}

function publishSnapshot(
  publish: (ScmPublishState & { admission: unknown }) | null
): ScmPublishState | null {
  if (!publish) return null
  const { admission: _admission, ...state } = publish
  return {
    ...state,
    plan: state.plan
      ? {
          ...state.plan,
          remotes: state.plan.remotes.map(copyRemote),
          newRemote: state.plan.newRemote ? copyRemote(state.plan.newRemote) : null
        }
      : null,
    reviewed: state.reviewed ? copyRemote(state.reviewed) : null
  }
}

function copyRemote(remote: GitPublishRemote): GitPublishRemote {
  return { ...remote, pushUrls: [...remote.pushUrls] }
}
