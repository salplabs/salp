import type { CiReport } from '@salplabs/protocol'
import { servicePayload } from './serviceClient'

export type { CiReport } from '@salplabs/protocol'

/** Run `salp ci` on the saved files of a project on this computer. */
export async function runLocalCi(rootPath: string): Promise<CiReport> {
  const { tauriServiceRequest } = await import('./tauriServiceTransport')
  const result = await tauriServiceRequest({
    domain: 'lint',
    request: { type: 'ci', rootPath }
  })
  if (result.type !== 'ci') throw new Error('The app answered with something other than a CI run.')
  return servicePayload(result)
}
