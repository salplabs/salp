import { createEffect, type Accessor } from '@solidjs/signals'
import type { FooterHintApi, FooterHintProvider } from './footerHints'

/** Bind a tab-local footer-hint provider and return its cleanup to Solid. */
export function useFooterHintBinding(
  api: FooterHintApi | null | undefined | Accessor<FooterHintApi | null | undefined>,
  provider: FooterHintProvider
) {
  const current = () => (typeof api === 'function' ? api() : api)
  createEffect(current, owner => owner?.register(provider))
  return {
    invalidate() {
      current()?.invalidate()
    }
  }
}
