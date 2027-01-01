import { statelessRequest } from './runtimeService'
import { servicePayload } from './serviceClient'
import type { IdeProjectConfigSnapshot } from '@salplabs/protocol'
export type { IdeProjectConfigSnapshot } from '@salplabs/protocol'

/** Soft config parsing stays authoritative in Rust for both hosts. */
export async function parseIdeProjectConfig(source: string): Promise<IdeProjectConfigSnapshot> {
  return servicePayload(
    await statelessRequest({ domain: 'project', request: { type: 'parseConfig', source } })
  )
}
