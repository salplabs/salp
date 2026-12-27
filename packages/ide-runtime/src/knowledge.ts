import { detectRuntimeKind } from './runtimeKind'
import type { KnowledgeRequest, KnowledgeResponse } from '@salpland/protocol'
export type {
  DocPage,
  DocResult,
  DocSource,
  KnowledgeRequest,
  KnowledgeResponse,
  MinecraftEdition,
  VanillaFile,
  VanillaText
} from '@salpland/protocol'

/**
 * Live Bedrock docs and vanilla samples, fetched by the Rust service: natively on
 * desktop, through the language worker's `fetch` in browsers. Nothing is bundled.
 */
export async function requestKnowledge(request: KnowledgeRequest): Promise<KnowledgeResponse> {
  if (detectRuntimeKind() === 'tauri') {
    const { tauriServiceRequest } = await import('./tauriServiceTransport')
    return tauriServiceRequest({ domain: 'knowledge', request }) as Promise<KnowledgeResponse>
  }
  const { languageKnowledge } = await import('./languageOps')
  return languageKnowledge(request)
}
