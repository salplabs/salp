import { afterEach, describe, expect, it } from 'vite-plus/test'
import {
  detectRuntimeKind,
  installRuntimeKind,
  resetRuntimeKindForTests,
  sniffRuntimeKind
} from './runtimeKind'

describe('detectRuntimeKind', () => {
  afterEach(() => {
    resetRuntimeKindForTests()
  })

  it('defaults to web outside Tauri', () => {
    expect(detectRuntimeKind()).toBe('web')
    expect(sniffRuntimeKind()).toBe('web')
  })

  it('prefers a boot-installed kind over sniffing', () => {
    installRuntimeKind('tauri')
    expect(detectRuntimeKind()).toBe('tauri')
    expect(sniffRuntimeKind()).toBe('web')
  })

  it('rejects a conflicting install', () => {
    installRuntimeKind('web')
    expect(() => installRuntimeKind('tauri')).toThrow(/already installed/)
  })

  it('allows reinstalling the same kind', () => {
    installRuntimeKind('web')
    installRuntimeKind('web')
    expect(detectRuntimeKind()).toBe('web')
  })
})
