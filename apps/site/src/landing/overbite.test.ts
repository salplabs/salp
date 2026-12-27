import assert from 'node:assert/strict'
import { it } from 'vite-plus/test'
import AdmZip from 'adm-zip'
import { packArchive } from '../lib/packArchive'
import { overbiteComparison } from './overbite'

it('compares the original Overbite with the model and texture in the download', () => {
  const { files, items } = overbiteComparison()
  const [model, texture] = items
  assert(model?.kind === 'model' && model.before && model.after)
  assert(texture?.kind === 'texture' && texture.after !== null)
  assert.equal(model.before.textures[0], texture.before)
  assert.equal(model.after.textures[0], texture.after)
  assert.notEqual(model.before.geometry, model.after.geometry)
  assert.notEqual(texture.before, texture.after)
  const name = 'overbite-gold-tooth'
  const zip = new AdmZip(packArchive('pull-request-previews', name))
  const geometry = files[model.after.geometry]!
  assert.deepEqual(geometry.json, JSON.parse(zip.readAsText(`${name}_${geometry.path}`)))
  assert.equal(
    files[texture.after]!.data,
    zip.readFile(`${name}_${texture.name}`)?.toString('base64')
  )
})
