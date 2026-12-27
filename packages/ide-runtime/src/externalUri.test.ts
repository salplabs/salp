// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { openExternalUri } from './externalUri'

afterEach(() => vi.restoreAllMocks())

describe('openExternalUri in a browser', () => {
  it('opens web pages in a new noopener tab instead of leaving the IDE', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    await openExternalUri('https://bedrock.dev/docs/stable/Items')
    expect(open).toHaveBeenCalledWith(
      'https://bedrock.dev/docs/stable/Items',
      '_blank',
      'noopener,noreferrer'
    )
  })
})
