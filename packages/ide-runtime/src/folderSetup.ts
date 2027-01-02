import type { ServiceClient } from './serviceClient'

/** What a folder without a `config.json` would become a project of. */
export type FolderSetup = {
  name: string
  /** Its pack folders and worlds. */
  packs: string[]
}
export type ConfirmFolderSetup = (setup: FolderSetup, signal?: AbortSignal) => Promise<boolean>

/**
 * Make a folder of packs a Salp project by adding the `config.json` that
 * importing the packs would create. Nothing is written until `confirm` agrees;
 * declining cancels opening the folder like closing the folder picker does.
 */
export async function setUpFolder(options: {
  name: string
  service: Pick<ServiceClient, 'request'>
  rootPath: string
  signal?: AbortSignal
  confirm?: ConfirmFolderSetup
}): Promise<void> {
  const { name, service, rootPath, signal } = options
  signal?.throwIfAborted()
  const { paths: packs } = await service.request(
    {
      domain: 'fs',
      request: { type: 'findPacks', rootPath }
    },
    signal
  )
  signal?.throwIfAborted()
  if (!packs.length || !options.confirm) {
    throw new Error(
      `“${name}” is not a Salp project: it has no config.json${packs.length ? '' : ' and no packs'}.`
    )
  }
  if (!(await options.confirm({ name, packs }, signal))) {
    throw new DOMException('Setting up the folder was cancelled', 'AbortError')
  }
  signal?.throwIfAborted()
  await service.request({ domain: 'fs', request: { type: 'adoptPacks', rootPath, name } }, signal)
}
