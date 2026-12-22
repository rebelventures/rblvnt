import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const src = fs.readFileSync(fileURLToPath(new URL('../risk/dashboard.mjs', import.meta.url)), 'utf8')
const start = src.indexOf("const rawBase='")
const end = src.indexOf('function renderThrust(')
const snippet = src.slice(start, end)

test('risk dashboard jsonFile fetches same-origin first without no-store for all three JSON datasets', async () => {
  assert.ok(!snippet.includes("cache:'no-store'"), 'jsonFile must not defeat caching with cache:no-store')
  const calls = []
  const ctx = {
    Date,
    Math,
    AbortSignal: { timeout: ms => ({ ms }) },
    fetch: async (url, opts) => {
      calls.push({ url, opts })
      return { ok: true, json: async () => ({ loaded: url }) }
    },
  }
  vm.runInNewContext(snippet, ctx)
  for (const name of ['snapshot.json', 'thrust.json', 'public-series.json']) {
    const res = await ctx.jsonFile(name)
    assert.ok(res.loaded.startsWith('./' + name + '?v=0.3-'), `expected same-origin first for ${name}, got ${res.loaded}`)
  }
  assert.equal(calls.length, 3)
  for (const c of calls) {
    assert.equal(c.opts.cache, undefined)
  }
})

test('risk dashboard jsonFile falls back to raw.githubusercontent.com if same-origin fails', async () => {
  const calls = []
  const ctx = {
    Date,
    Math,
    AbortSignal: { timeout: ms => ({ ms }) },
    fetch: async (url) => {
      calls.push(url)
      if (url.startsWith('./')) return { ok: false, status: 503 }
      return { ok: true, json: async () => ({ fallback: url }) }
    },
  }
  vm.runInNewContext(snippet, ctx)
  const res = await ctx.jsonFile('snapshot.json')
  assert.equal(calls.length, 2)
  assert.ok(calls[0].startsWith('./snapshot.json?v=0.3-'))
  assert.ok(calls[1].startsWith('https://raw.githubusercontent.com/rebelventures/rblvnt/main/risk/snapshot.json?v=0.3-'))
  assert.equal(res.fallback, calls[1])
})
