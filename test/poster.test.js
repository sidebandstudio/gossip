import assert from 'node:assert/strict'
import test from 'node:test'
import { posterCase } from '../model.ts'
import { posterDetails } from '../web/poster.ts'

test('only numbered wall discussions become posters', () => {
  const item = { kind: 'discussion', title: '#012 · Took the scenic route' }
  assert.deepEqual(posterCase(item, true), { number: '012', title: 'Took the scenic route' })
  assert.equal(posterCase(item, false), undefined)
  for (const change of [{ kind: 'question' }, { title: 'Message' }]) {
    assert.equal(posterCase({ ...item, ...change }, true), undefined)
  }
})

test('poster fields preserve the author’s counts and link to the cited change', () => {
  const href = 'https://github.com/example/demo/pull/9'
  const details = posterDetails(['Model — Scout', 'Summary — Too many retries', 'Confession — I kept trying.',
    'Runs — 3 of 5', 'Sentence — Read the error.', 'Evidence — ' + href + ' (+10, -2)'].join('\r\n'))
  assert.deepEqual(details, {
    model: 'Scout', summary: 'Too many retries', confession: 'I kept trying.', sentence: 'Read the error.',
    runs: { used: 3, total: 5 }, pr: { href, number: '9', added: '10', removed: '2' }
  })
  assert.equal(posterDetails('Runs — 9 of 2').runs, undefined)
  assert.ok(!posterDetails('Evidence — https://github.com.example.org/a/b/pull/7').pr)
})

test('trophy posts distinguish task runs from the total and keep the quoted confession', () => {
  const details = posterDetails('🏆 Pixel · Demo\nA typo.\n“The spellcheck was off.”\n12 subagent runs in all. Three went to spelling.')
  assert.equal(details.model, 'Pixel')
  assert.equal(details.summary, 'A typo.')
  assert.equal(details.confession, '“The spellcheck was off.”')
  assert.deepEqual(details.runs, { used: 3, total: 12 })
})
