import { createEffect, untrack, type Accessor } from '@solidjs/signals'
import type { FooterHintApi, FooterHintProvider } from './footerHints'

/** Bind a tab-local footer-hint provider and return its cleanup to Solid. */
export function useFooterHintBinding(
  api: Accessor<FooterHintApi | null | undefined>,
  provider: FooterHintProvider
) {
  createEffect(api, owner => owner?.register(provider))
  return {
    invalidate() {
      untrack(api)?.invalidate()
    }
  }
}
