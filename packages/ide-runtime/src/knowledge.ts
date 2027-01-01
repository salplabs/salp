import { statelessRequest } from './runtimeService'
import type { KnowledgeRequest, KnowledgeResponse } from '@salplabs/protocol'
export type {
  DocPage,
  DocResult,
  DocSource,
  KnowledgeRequest,
  KnowledgeResponse,
  MinecraftEdition,
  VanillaFile,
  VanillaText
} from '@salplabs/protocol'

/**
 * Live Bedrock docs and vanilla samples, fetched by the Rust service: natively on
 * desktop, through the language worker's `fetch` in browsers. Nothing is bundled.
 */
export async function requestKnowledge(request: KnowledgeRequest): Promise<KnowledgeResponse> {
  return statelessRequest({ domain: 'knowledge', request })
}
