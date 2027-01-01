import { expect, it } from 'vitest'
import { parseGeometryDocument } from '@salplabs/editor-model'
import { blankGeometrySource } from './runtime/session/geometrySource'

it('starts an empty geometry file as a blank model named after it', () => {
  const document = parseGeometryDocument(
    JSON.parse(blankGeometrySource('RP/models/entity/My Dragon.geo.json'))
  )
  expect(document?.geometries[0]?.description.identifier).toBe('geometry.my_dragon')
  expect(document?.geometries[0]?.bones).toEqual([])
})
