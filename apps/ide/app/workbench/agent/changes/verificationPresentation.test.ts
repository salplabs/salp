import { describe, expect, it } from 'vitest'
import { verificationPresentation } from './verificationPresentation'

describe('review verification wording', () => {
  it('limits a clean result to checked text and exposes unchecked files', () => {
    const result = verificationPresentation({ state: 'clean', checkedFiles: 2, uncheckedFiles: 3 })
    expect(result.label).toBe('No new problems')
    expect(result.detail).toContain('2 text files checked')
    expect(result.detail).toContain('3 files not checked')
  })

  it('does not claim idle or stopped work is still running', () => {
    expect(verificationPresentation({ state: 'idle' }).label).toBe('Not checked')
    expect(
      verificationPresentation({
        state: 'unchecked',
        reason: 'Turn stopped before text diagnostics ran.'
      })
    ).toMatchObject({ label: 'Not checked', detail: 'Turn stopped before text diagnostics ran.' })
  })

  it('shows failed check details and diagnostic counts', () => {
    expect(
      verificationPresentation({ state: 'failed', message: 'Language service disconnected.' })
    ).toMatchObject({ label: 'Check failed', detail: 'Language service disconnected.' })
    expect(
      verificationPresentation({
        state: 'issues',
        errors: 2,
        warnings: 1,
        lines: [],
        checkedFiles: 1
      })
    ).toMatchObject({
      label: '2 errors · 1 warning',
      detail: '1 text file checked.'
    })
  })
})
