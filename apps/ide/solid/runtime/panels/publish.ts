import { createStore, snapshot } from '@solidjs/signals'
import type { GitNewRemote, GitPublishPlan, GitPublishRemote } from '@salplabs/ide-runtime/protocol'
import type { useSourceControl } from '~/components/sidebar/views/scm/useSourceControl'

/** `remote` names a configured remote; an empty string adds `name`/`url` as a new one. */
type PublishForm = {
  loading: boolean
  pending: boolean
  plan: GitPublishPlan | null
  remote: string
  name: string
  url: string
  /** The new remote as Git resolved it, once `name`/`url` were reviewed. */
  reviewed: GitPublishRemote | null
  error: string | null
  stale: boolean
}

// Keep the chosen remote across refreshes, including a new one Git kept after a
// failed push; otherwise prefer `origin`, then the first. A chosen remote that
// disappeared is not swapped for another: the form asks for it again instead.
function adoptPlan(form: PublishForm, plan: GitPublishPlan) {
  const names = plan.remotes.map(remote => remote.name)
  form.plan = plan
  form.loading = false
  if (form.remote && !names.includes(form.remote)) {
    form.name = form.remote
    form.url = ''
    form.remote = ''
    form.reviewed = null
    return
  }
  if (!form.remote && !plan.newRemote && names.includes(form.name.trim()))
    form.remote = form.name.trim()
  if (form.remote ? !names.includes(form.remote) : !plan.newRemote)
    form.remote = names.includes('origin') ? 'origin' : (names[0] ?? '')
  form.reviewed = form.remote ? null : plan.newRemote
}

export type Publish = ReturnType<typeof createPublish>

/** One publish dialog. A closed dialog keeps its own form, so a late answer changes nothing. */
export function createPublish(
  git: Pick<ReturnType<typeof useSourceControl>, 'busy' | 'publish' | 'publishPlan'>,
  isCurrent: () => boolean,
  close: () => void
) {
  const [form, setForm] = createStore<PublishForm>({
    loading: true,
    pending: false,
    plan: null,
    remote: '',
    name: 'origin',
    url: '',
    reviewed: null,
    error: null,
    stale: false
  })
  const target = () =>
    (form.remote
      ? form.plan?.remotes.find(remote => remote.name === form.remote)
      : form.reviewed) ?? null

  async function load(newRemote: GitNewRemote | null = null) {
    setForm(form => {
      form.loading = true
      form.error = null
    })
    try {
      const plan = await git.publishPlan(newRemote)
      setForm(form => {
        adoptPlan(form, plan)
        form.stale = false
      })
    } catch (cause) {
      setForm(form => {
        form.loading = false
        form.error = cause instanceof Error ? cause.message : String(cause)
      })
    }
  }

  function update(patch: { remote?: string; name?: string; url?: string }) {
    setForm(form => {
      if (form.loading || form.pending) return
      Object.assign(form, patch)
      form.error = null
      if (patch.remote === '' && form.plan?.remotes.some(({ name }) => name === form.name.trim()))
        form.name = ''
      if (patch.remote === undefined) form.reviewed = null
    })
  }

  /** Reviews a new remote first, and publishes to one that was reviewed. */
  async function confirm() {
    const { plan, remote, name, url, loading, pending } = snapshot(form)
    if (!plan || loading || pending || !isCurrent()) return
    const to = snapshot(target())
    if (!to) {
      if (name.trim() && url.trim()) await load({ name: name.trim(), url: url.trim() })
      return
    }
    if (git.busy()) return
    setForm(form => {
      form.pending = true
      form.error = null
    })
    const result = await git.publish({
      remote: to.name,
      newRemoteUrl: remote ? null : url.trim(),
      pushUrls: to.pushUrls,
      branch: plan.branch,
      head: plan.head
    })
    if (typeof result === 'boolean') return close()
    setForm(form => {
      adoptPlan(form, result)
      form.pending = false
      form.stale = true
    })
  }

  void load()
  return { form, target, update, confirm, close }
}
