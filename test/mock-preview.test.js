import assert from 'node:assert/strict'
import test from 'node:test'
import { mockAnchor, mockPath, mockSizes } from '../model.ts'

test('mock links round-trip each layout, including the original phone size', () => {
  assert.equal(mockPath(7, 41, 9), '/?project=7&topic=41#mock-9')
  for (const [size, width, height] of [
    ['fit', 0, 0], ['desktop', 1280, 800], ['phone', 390, 844], ['iphone', 402, 874],
    ['duo-folded', 466, 678], ['duo-upright', 669, 951], ['duo-wide', 951, 669]
  ]) {
    const { hash } = new URL(mockPath(7, 41, 9, size), 'https://example.com')
    const [, id, selected = 'fit'] = hash.match(mockAnchor)
    assert.equal(id, '9')
    assert.equal(selected, size)
    assert.deepEqual([mockSizes[selected].width, mockSizes[selected].height], [width, height])
  }
  assert.equal(mockAnchor.test('#mock-9-duo-unknown'), false)
  assert.equal(mockAnchor.test('#mock-9-duo-wide-extra'), false)
})
