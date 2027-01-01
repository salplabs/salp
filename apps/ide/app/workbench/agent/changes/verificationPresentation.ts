import type { VerificationState } from './changeset'

/** Diagnostics only cover supported text files; they do not validate texture or structure content. */
export function verificationPresentation(state: VerificationState): {
  label: string
  detail: string
} {
  const unchecked = 'uncheckedFiles' in state ? (state.uncheckedFiles ?? 0) : 0
  const checked = 'checkedFiles' in state ? state.checkedFiles : undefined
  const scope = [
    checked === undefined ? '' : `${checked} text file${checked === 1 ? '' : 's'} checked.`,
    unchecked
      ? `${unchecked} file${unchecked === 1 ? '' : 's'} not checked, including binary assets or deleted files.`
      : ''
  ]
    .filter(Boolean)
    .join(' ')
  if (state.state === 'clean')
    return {
      label: 'No new problems',
      detail: scope || 'These changes add no errors or warnings.'
    }
  if (state.state === 'issues') {
    const counts = [
      state.errors ? `${state.errors} error${state.errors === 1 ? '' : 's'}` : '',
      state.warnings ? `${state.warnings} warning${state.warnings === 1 ? '' : 's'}` : ''
    ]
      .filter(Boolean)
      .join(' · ')
    return {
      label: counts || 'New problems',
      detail: scope
    }
  }
  if (state.state === 'running')
    return {
      label: 'Checking…',
      detail: ''
    }
  if (state.state === 'failed')
    return {
      label: 'Check failed',
      detail: state.message
    }
  if (state.state === 'unchecked')
    return {
      label: 'Not checked',
      detail: state.reason ?? 'These changes have not been checked.'
    }
  return {
    label: 'Not checked',
    detail: 'These changes have not been checked.'
  }
}
