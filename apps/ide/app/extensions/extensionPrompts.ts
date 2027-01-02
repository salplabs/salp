import { createEffect, untrack } from '@solidjs/signals'
import { isOperationRetired } from '@salplabs/ide-core/workspace'
import type { BuildStats } from '@salplabs/protocol'
import type { NotificationSink } from '~/shell/notifications/notifications'
import { Cell } from '~/shared/cell'
import { browserStorage, readStored, writeStored } from '~/shared/persistentStorage'
import type { InstalledExtensions, TrustQuestion } from './installedExtensions'

const declinedKey = (projectId: string) => `salp-ide-unlisted-extensions:${projectId}`
function declined(projectId: string): string[] {
  try {
    const ids: unknown = JSON.parse(readStored(browserStorage(), declinedKey(projectId)) ?? '[]')
    return Array.isArray(ids) ? ids.map(String) : []
  } catch {
    return []
  }
}

/** What the app asks about extensions on its own: what a project brings, lacks and doesn't list. */
export function createExtensionPrompts(options: {
  installed: InstalledExtensions
  toast: NotificationSink
  buildStats: () => BuildStats | null
}) {
  const { installed, toast } = options
  const question = new Cell<TrustQuestion | null>(null)
  /** What the user was asked since the project was opened. */
  const asked = new Set<string>()
  /** The extensions that the message about unlisted ones names. */
  let offered: readonly string[] = []
  const isNew = (key: string) => !asked.has(key) && !!asked.add(key)

  async function attempt(title: string, work: () => Promise<unknown>) {
    try {
      await work()
    } catch (cause) {
      // Another project was opened.
      if (isOperationRetired(cause)) return
      const description = cause instanceof Error ? cause.message : String(cause)
      toast.add({ title, description, color: 'error' })
    }
  }

  function offerMissing() {
    const { missing } = installed.listNow()
    if (!missing.filter(({ id, version }) => isNew(`missing:${id}:${version}`)).length) return
    const names = missing.map(({ id, version }) => `${id} ${version}`).join(', ')
    toast.add({
      id: 'extensions-missing',
      title: missing.length === 1 ? 'An extension is missing' : 'Extensions are missing',
      description: `Not installed: ${names}.`,
      icon: 'i-lucide-puzzle',
      color: 'warning',
      duration: 0,
      actions: [
        {
          label: 'Install',
          onClick: () =>
            attempt('Could not install the extensions', () =>
              installed.installAll(installed.listNow().missing)
            )
        }
      ]
    })
  }

  function askForTrust() {
    const open = untrack(installed.unanswered)
    const keys = open.extensions.map(({ id, source }) => `trust:${source}:${id}`)
    if (open.scripts) keys.push('scripts')
    if (keys.filter(isNew).length) question.set(open)
  }

  createEffect(
    () => ({ project: installed.listedProject(), list: installed.list() }),
    ({ project, list }, previous) => {
      if (project?.id !== previous?.project?.id) {
        asked.clear()
        question.set(null)
        toast.remove?.('extensions-missing')
        toast.remove?.('extensions-unlisted')
      }
      if (!project) return
      // The user can also change this in the Extensions view or outside of Salp.
      if (!list.missing.length) toast.remove?.('extensions-missing')
      const unlisted = list.extensions.filter(item => item.source === 'global')
      if (offered.length && !unlisted.some(item => offered.includes(item.id))) {
        offered = []
        toast.remove?.('extensions-unlisted')
      }
      askForTrust()
      offerMissing()
    }
  )

  createEffect(options.buildStats, stats => {
    const project = untrack(installed.listedProject)
    const { global, extensions } = installed.listNow()
    if (!project || !stats?.unlistedExtensions?.length) return
    const turnedDown = declined(project.id)
    const ids = stats.unlistedExtensions.filter(id => global[id] && !turnedDown.includes(id))
    if (!ids.filter(id => isNew(`unlisted:${id}`)).length) return
    const names = ids.map(id => extensions.find(item => item.id === id)?.name ?? id)
    const only = names.length === 1
    offered = ids
    toast.add({
      id: 'extensions-unlisted',
      title: only ? `Add ${names[0]} to the project?` : 'Add extensions to the project?',
      description: `The build used ${names.join(', ')}, which config.json doesn’t list. Others who build this project won’t have ${only ? 'it' : 'them'}.`,
      icon: 'i-lucide-puzzle',
      duration: 0,
      actions: [
        {
          label: 'Add to project',
          onClick: () =>
            attempt('Could not add the extensions', () =>
              installed.installAll(
                ids.map(id => ({ id, version: global[id]!, source: 'listed' as const }))
              )
            )
        },
        {
          label: 'Don’t ask again',
          onClick: () =>
            writeStored(
              browserStorage(),
              declinedKey(project.id),
              JSON.stringify([...turnedDown, ...ids])
            )
        }
      ]
    })
  })

  return {
    notice: installed.notice,
    question: () => question.value,
    /** Asks about everything that isn't allowed, also after the user turned it down. */
    ask(about: TrustQuestion) {
      question.set(about)
    },
    /** Closing the question leaves it open, so the next start asks again. */
    async answer(allowed: boolean | null) {
      const answered = question.now
      question.set(null)
      if (answered && allowed !== null)
        await attempt('Could not save your answer', () => installed.trust(answered, allowed))
    }
  }
}
export type ExtensionPrompts = ReturnType<typeof createExtensionPrompts>
