import { describe, expect, it } from 'vite-plus/test'
import {
  createFeatureViewResolver,
  resolveFeatureView,
  type FeatureViewCatalog
} from './featureView'

const fallback = {
  category: 'Files',
  group: 'file',
  label: 'File',
  folderLabel: 'Files',
  showFileName: true
}
const custom = {
  category: 'Custom Machines',
  group: 'machine',
  label: 'Machine',
  folderLabel: 'Machines',
  showFileName: false
}
const imported = {
  group: 'imported',
  label: 'Imported',
  folderLabel: 'Imported Files',
  showFileName: true
}
const catalog: FeatureViewCatalog = {
  fallback,
  fileTypes: { newMachine: custom },
  roles: { imported }
}

describe('feature view metadata', () => {
  it('resolves a previously unseen file definition entirely from its metadata', () => {
    const resolve = createFeatureViewResolver(catalog)
    expect(resolve('newMachine')).toEqual(custom)
    expect(resolve('newMachine', 'seed')).toEqual(custom)
  })

  it('applies role presentation while preserving the file definition category', () => {
    const resolve = createFeatureViewResolver(catalog)
    expect(resolve('newMachine', 'imported')).toEqual({ ...custom, ...imported })
    expect(resolve('unknown', 'imported')).toEqual({ ...fallback, ...imported })
  })

  it('keeps unknown and prototype property names generic and keeps their filenames visible', () => {
    const resolve = createFeatureViewResolver(catalog)
    expect(resolve('notRegistered')).toEqual(fallback)
    expect(resolve('constructor', 'toString')).toEqual(fallback)
    expect(resolve('newMachine', 'constructor')).toEqual(custom)
  })

  it('uses generic and imported presentation without any authored file types', () => {
    expect(resolveFeatureView('texture', 'imported')).toEqual({ ...fallback, ...imported })
    expect(resolveFeatureView('unknown')).toEqual(fallback)
  })
})
