import { describe, expect, it } from 'vite-plus/test'
import {
  assertProtocol,
  assertSalpCapabilities,
  hostErrorFromUnknown,
  isHostError,
  HostFailure
} from './protocol'
import { PROTOCOL_VERSION } from '@salplabs/protocol'

describe('protocol negotiation', () => {
  it('accepts a matching host with the required capabilities', () => {
    expect(() =>
      assertProtocol({ protocolVersion: PROTOCOL_VERSION, capabilities: ['build', 'search'] }, [
        'build'
      ])
    ).not.toThrow()
  })
  it.each([
    null,
    {},
    { protocolVersion: 0, capabilities: ['build'] },
    { protocolVersion: PROTOCOL_VERSION, capabilities: ['search'] },
    { protocolVersion: PROTOCOL_VERSION, capabilities: [1] },
    { protocolVersion: PROTOCOL_VERSION, capabilities: ['build', 'unknown'] }
  ])('rejects incompatible host metadata: %j', info => {
    expect(() => assertProtocol(info, ['build'])).toThrow('incompatible protocol')
  })
})

describe('host error validation', () => {
  const valid = {
    code: 'commit-failed',
    message: 'write failed',
    paths: ['out/a.json'],
    causes: ['disk full']
  }

  it('retains structured build diagnostics through HostFailure', () => {
    const wire = {
      ...valid,
      code: 'invalid-input' as const,
      diagnostic: {
        message: 'invalid JSON',
        code: 'salp::json',
        severity: 'error' as const,
        help: 'remove the trailing comma',
        url: null,
        source: { name: 'BP/example.json', text: '{"value":1,}' },
        labels: [{ offset: 10, length: 1, label: 'here', primary: true }],
        related: [],
        cause: null,
        causes: []
      }
    }
    expect(hostErrorFromUnknown(new HostFailure(wire))).toEqual(wire)
  })

  it('preserves a valid wire error', () => {
    expect(isHostError(valid)).toBe(true)
    expect(hostErrorFromUnknown(valid)).toEqual(valid)
  })

  it.each([
    { ...valid, code: 'EIO' },
    { ...valid, paths: [17] },
    { ...valid, causes: [new Error('disk full')] }
  ])('rejects malformed wire errors: %j', value => {
    expect(isHostError(value)).toBe(false)
  })

  it('drops non-string overwrite rules without losing the underlying host error', () => {
    const error = { ...valid, code: 'unmanaged-pack' }
    const malformed = { ...error, overwrite: true }
    expect(isHostError(malformed)).toBe(false)
    expect(hostErrorFromUnknown(malformed)).toEqual(error)
    expect(hostErrorFromUnknown({ ...error, overwrite: 'demo@1' }).overwrite).toBe('demo@1')
  })

  it('discards malformed optional diagnostics without losing the underlying error', () => {
    const value = { ...valid, diagnostic: { message: 'invalid', labels: [{ offset: -1 }] } }
    expect(isHostError(value)).toBe(false)
    expect(hostErrorFromUnknown(value)).toEqual(valid)
  })

  it('normalizes foreign errors without publishing a foreign code', () => {
    expect(
      hostErrorFromUnknown(
        { ...valid, code: 'EIO', paths: [17, 'out/a.json'], causes: [null, 'disk full'] },
        'commit-failed'
      )
    ).toEqual(valid)
  })

  it('preserves known codes while filtering malformed details', () => {
    expect(hostErrorFromUnknown({ ...valid, paths: [null, 'out/a.json'] })).toEqual(valid)
  })

  it.each([
    ['NotFoundError', 'not-found'],
    ['TypeMismatchError', 'invalid-input'],
    ['NotAllowedError', 'permission-denied'],
    ['SecurityError', 'permission-denied'],
    ['AbortError', 'cancelled']
  ])('preserves browser exception kind %s without inspecting its message', (name, code) => {
    expect(hostErrorFromUnknown(new DOMException('localized detail', name))).toEqual({
      code,
      message: 'localized detail',
      paths: [],
      causes: []
    })
  })

  it('keeps the explicit fallback for unknown browser exception kinds', () => {
    expect(
      hostErrorFromUnknown(new DOMException('unknown detail', 'UnknownError'), 'commit-failed').code
    ).toBe('commit-failed')
  })
})

describe('service capability validation', () => {
  const valid = {
    version: '0.1.0',
    build: true,
    session: true,
    lsp: true,
    fileSystemAccessRequired: false,
    modes: ['debug', 'production']
  }
  it('accepts generated service capabilities', () => {
    expect(() => assertSalpCapabilities(valid)).not.toThrow()
  })
  it.each([null, {}, { ...valid, build: 'true' }, { ...valid, modes: ['release'] }])(
    'rejects malformed metadata: %j',
    value => {
      expect(() => assertSalpCapabilities(value)).toThrow('invalid service capabilities')
    }
  )
})
