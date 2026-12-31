import type { StructureCreateRequest } from '@salplabs/protocol'
import type { McStructureCreateOptions } from './mcstructure'

/** Convert named editor axes to the compact host tuple once for both adapters. */
export function toStructureCreateRequest(
  options: McStructureCreateOptions
): StructureCreateRequest {
  return {
    size: [options.size.x, options.size.y, options.size.z],
    initialBlock: options.initialBlock
  }
}
