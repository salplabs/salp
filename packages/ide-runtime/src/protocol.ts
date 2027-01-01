import {
  PROTOCOL_VERSION,
  ERROR_CODES,
  HOST_CAPABILITIES,
  type ErrorCode,
  type DiagnosticReport,
  type HostCapability,
  type HostError,
  type ProtocolInfo,
  type SalpCapabilities
} from '@salplabs/protocol'

export type { ErrorCode, HostError, ProtocolInfo, HostCapability }

const errorCodes: ReadonlySet<string> = new Set(ERROR_CODES)
const hostCapabilities: ReadonlySet<string> = new Set(HOST_CAPABILITIES)

function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && errorCodes.has(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

function isDiagnosticReport(value: unknown): value is DiagnosticReport {
  if (!value || typeof value !== 'object') return false
  const report = value as Partial<DiagnosticReport>
  const nullableString = (entry: unknown) => entry === null || typeof entry === 'string'
  return (
    typeof report.message === 'string' &&
    nullableString(report.code) &&
    nullableString(report.help) &&
    nullableString(report.url) &&
    ['error', 'warning', 'advice'].includes(report.severity ?? '') &&
    (report.source === null ||
      (!!report.source &&
        typeof report.source === 'object' &&
        nullableString(report.source.name) &&
        typeof report.source.text === 'string')) &&
    Array.isArray(report.labels) &&
    report.labels.every(
      label =>
        label &&
        typeof label === 'object' &&
        Number.isSafeInteger(label.offset) &&
        label.offset >= 0 &&
        Number.isSafeInteger(label.length) &&
        label.length >= 0 &&
        nullableString(label.label) &&
        typeof label.primary === 'boolean'
    ) &&
    Array.isArray(report.related) &&
    report.related.every(isDiagnosticReport) &&
    (report.cause === null || isDiagnosticReport(report.cause)) &&
    isStringArray(report.causes)
  )
}

/** Runtime Error carrying the shared host wire payload. */
export class HostFailure extends Error {
  readonly code: ErrorCode
  readonly paths: string[]
  readonly causes: string[]
  readonly diagnostic?: HostError['diagnostic']
  readonly overwrite?: string

  constructor(error: HostError) {
    super(error.message)
    this.name = 'HostFailure'
    this.code = error.code
    this.paths = error.paths
    this.causes = error.causes
    this.diagnostic = error.diagnostic
    this.overwrite = error.overwrite
  }

  toHostError(): HostError {
    return {
      code: this.code,
      message: this.message,
      paths: this.paths,
      causes: this.causes,
      ...(this.diagnostic ? { diagnostic: this.diagnostic } : {}),
      ...(this.overwrite ? { overwrite: this.overwrite } : {})
    }
  }
}

export function isHostError(value: unknown): value is HostError {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<HostError>
  return (
    isErrorCode(candidate.code) &&
    typeof candidate.message === 'string' &&
    isStringArray(candidate.paths) &&
    isStringArray(candidate.causes) &&
    (candidate.overwrite === undefined || typeof candidate.overwrite === 'string') &&
    (candidate.diagnostic === undefined || isDiagnosticReport(candidate.diagnostic))
  )
}

export function hostErrorFromUnknown(value: unknown, fallback: ErrorCode = 'internal'): HostError {
  if (value instanceof HostFailure) return value.toHostError()
  if (isHostError(value)) return value
  if (typeof value === 'string') {
    return { code: fallback, message: value, paths: [], causes: [] }
  }
  if (typeof DOMException !== 'undefined' && value instanceof DOMException) {
    let code = fallback
    switch (value.name) {
      case 'NotFoundError':
        code = 'not-found'
        break
      case 'TypeMismatchError':
        code = 'invalid-input'
        break
      case 'NotAllowedError':
      case 'SecurityError':
        code = 'permission-denied'
        break
      case 'AbortError':
        code = 'cancelled'
        break
    }
    return { code, message: value.message, paths: [], causes: [] }
  }
  if (
    value &&
    typeof value === 'object' &&
    'message' in value &&
    typeof (value as { message: unknown }).message === 'string'
  ) {
    const record = value as Record<string, unknown>
    const message = record.message as string
    const code = isErrorCode(record.code) ? record.code : fallback
    const paths = Array.isArray(record.paths)
      ? record.paths.filter((path): path is string => typeof path === 'string')
      : []
    const causes =
      value instanceof AggregateError
        ? value.errors.map(error => (error instanceof Error ? error.message : String(error)))
        : Array.isArray(record.causes)
          ? record.causes.filter((cause): cause is string => typeof cause === 'string')
          : []
    return {
      code,
      message,
      paths,
      causes,
      ...(isDiagnosticReport(record.diagnostic) ? { diagnostic: record.diagnostic } : {})
    }
  }
  return { code: fallback, message: String(value ?? 'Unknown host error'), paths: [], causes: [] }
}

export function isCancellation(value: unknown): boolean {
  return (
    (value instanceof HostFailure && value.code === 'cancelled') ||
    (typeof DOMException !== 'undefined' &&
      value instanceof DOMException &&
      value.name === 'AbortError')
  )
}

export function assertProtocol(
  value: unknown,
  required: HostCapability[] = []
): asserts value is ProtocolInfo {
  const info = value as Partial<ProtocolInfo> | null
  if (
    !info ||
    info.protocolVersion !== PROTOCOL_VERSION ||
    !Array.isArray(info.capabilities) ||
    !info.capabilities.every(
      capability => typeof capability === 'string' && hostCapabilities.has(capability)
    ) ||
    required.some(capability => !info.capabilities!.includes(capability))
  ) {
    throw new HostFailure({
      code: 'protocol-mismatch',
      message:
        'The UI and Salp host have incompatible protocol versions or capabilities. Rebuild and restart them together.',
      paths: [],
      causes: []
    })
  }
}

/** Validate service metadata before exposing a generated host contract. */
export function assertSalpCapabilities(value: unknown): asserts value is SalpCapabilities {
  const info = value as Partial<SalpCapabilities> | null
  if (
    !info ||
    typeof info !== 'object' ||
    typeof info.version !== 'string' ||
    typeof info.build !== 'boolean' ||
    typeof info.session !== 'boolean' ||
    typeof info.lsp !== 'boolean' ||
    typeof info.fileSystemAccessRequired !== 'boolean' ||
    !Array.isArray(info.modes) ||
    !info.modes.every(mode => mode === 'debug' || mode === 'production')
  ) {
    throw new HostFailure({
      code: 'protocol-mismatch',
      message: 'The Salp host returned invalid service capabilities.',
      paths: [],
      causes: []
    })
  }
}
