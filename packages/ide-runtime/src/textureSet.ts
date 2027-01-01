import { statelessRequest } from './runtimeService'

/**
 * Parse and validate a Bedrock texture set using the shared Rust catalog.
 * The native and browser hosts expose the same serialized document shape.
 */
export async function parseTextureSet(source: string): Promise<unknown> {
  return (
    await statelessRequest({ domain: 'language', request: { type: 'parseTextureSet', source } })
  ).value
}
