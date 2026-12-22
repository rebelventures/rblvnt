import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const data = JSON.parse(fs.readFileSync(new URL('../lab/open-work.json', import.meta.url), 'utf8'))

test('lab/open-work.json has valid structure and excludes closed #90 and resolved #89 (#135/K-18)', () => {
  assert.match(data.asOf, /^\d{4}-\d{2}-\d{2}$/)
  assert.ok(Array.isArray(data.items))
  const ids = data.items.map(item => item.id)
  assert.equal(new Set(ids).size, ids.length, 'duplicate ticket IDs in open-work.json')
  assert.ok(!ids.includes(90), 'closed ticket #90 must not be listed as open')
  assert.ok(!ids.includes(89), 'resolved ticket #89 must not be listed as open')
  for (const item of data.items) {
    assert.equal(typeof item.id, 'number')
    assert.ok(typeof item.priority === 'string' && item.priority.length > 0)
    assert.ok(typeof item.summary === 'string' && item.summary.length > 10)
  }
})
