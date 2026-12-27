import { describe, expect, it } from 'vitest'
import type { ProjectCatalogEntry } from '@salpland/ide-runtime/protocol'
import {
  canLocateProject,
  displayProjectLocation,
  projectAttentionLabel,
  projectHue,
  projectInitials
} from './libraryCatalog'

function entry(overrides: Partial<ProjectCatalogEntry> = {}): ProjectCatalogEntry {
  return {
    id: 'p',
    name: 'p',
    origin: 'native',
    locationKey: '/tmp/p',
    lastOpenedAt: 0,
    createdAt: 0,
    permission: 'granted',
    valid: true,
    ...overrides
  }
}

describe('displayProjectLocation', () => {
  it('shortens home directories', () => {
    expect(displayProjectLocation('/Users/ben/Desktop/Blightbound')).toBe('~/Desktop/Blightbound')
    expect(displayProjectLocation('/home/ben/addons')).toBe('~/addons')
    expect(displayProjectLocation('C:\\Users\\ben\\addons')).toBe('~\\addons')
    expect(displayProjectLocation('/private/tmp/x')).toBe('/private/tmp/x')
  })

  it('hides logical browser keys', () => {
    expect(displayProjectLocation('opfs:projects/x')).toBeNull()
    expect(displayProjectLocation('fsa:legacy')).toBeNull()
  })
})

describe('projectInitials', () => {
  it('derives initials from words, kebab case and camel case', () => {
    expect(projectInitials('Sky Islands')).toBe('SI')
    expect(projectInitials('salp-native-final-20260927')).toBe('SN')
    expect(projectInitials('AstroExp')).toBe('AE')
    expect(projectInitials('Blightbound')).toBe('BL')
    expect(projectInitials('')).toBe('?')
  })
})

describe('projectHue', () => {
  it('is stable and in range', () => {
    expect(projectHue('Sky Islands')).toBe(projectHue('Sky Islands'))
    expect(projectHue('Sky Islands')).toBeGreaterThanOrEqual(0)
    expect(projectHue('Sky Islands')).toBeLessThan(360)
  })
})

describe('projectAttentionLabel', () => {
  it('reports only actionable states', () => {
    expect(projectAttentionLabel(entry())).toBeNull()
    expect(projectAttentionLabel(entry({ permission: 'prompt' }))).toBe('Needs access')
    expect(projectAttentionLabel(entry({ permission: 'missing' }))).toBe('Missing')
    expect(projectAttentionLabel(entry({ valid: false }))).toBe('Invalid project')
    expect(projectAttentionLabel(entry({ permission: 'missing', valid: false }))).toBe('Missing')
  })
})

describe('canLocateProject', () => {
  it('admits only missing standalone desktop projects', () => {
    expect(canLocateProject(entry({ permission: 'missing', valid: false }))).toBe(true)
    expect(canLocateProject(entry())).toBe(false)
    expect(canLocateProject(entry({ permission: 'missing', libraryId: 'lib' }))).toBe(false)
    expect(
      canLocateProject(entry({ permission: 'missing', origin: 'fsa-direct', locationKey: 'fsa:p' }))
    ).toBe(false)
  })
})
