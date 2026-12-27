import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const src = fs.readFileSync(fileURLToPath(new URL('../risk/dashboard.mjs', import.meta.url)), 'utf8')
const start = src.indexOf("const dataBase='")
const end = src.indexOf('function renderThrust(')
assert.ok(start >= 0 && end > start, 'expected dataBase..renderThrust snippet in risk/dashboard.mjs')
const snippet = src.slice(start, end)

const DATASETS = ['snapshot.json', 'thrust.json', 'public-series.json']
const DATA_PREFIX = 'https://raw.githubusercontent.com/rebelventures/rblvnt/data/risk/'
const MAIN_PREFIX = 'https://raw.githubusercontent.com/rebelventures/rblvnt/main/risk/'

test('risk dashboard jsonFile fetches data branch first without no-store for all three JSON datasets', async () => {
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
  for (const name of DATASETS) {
    const res = await ctx.jsonFile(name)
    assert.ok(res.loaded.startsWith(DATA_PREFIX + name + '?v=0.3-'), `expected data branch first for ${name}, got ${res.loaded}`)
  }
  assert.equal(calls.length, 3)
  for (const c of calls) {
    assert.equal(c.opts.cache, undefined)
  }
})

test('risk dashboard jsonFile falls back from data to same-origin (./) then main for all three JSON datasets without no-store', async () => {
  for (const name of DATASETS) {
    // 1. data fails -> falls back to ./ (same-origin)
    const calls1 = []
    const ctx1 = {
      Date,
      Math,
      AbortSignal: { timeout: ms => ({ ms }) },
      fetch: async (url, opts) => {
        calls1.push({ url, opts })
        if (url.startsWith(DATA_PREFIX)) return { ok: false, status: 404 }
        return { ok: true, json: async () => ({ fallback: url }) }
      },
    }
    vm.runInNewContext(snippet, ctx1)
    const res1 = await ctx1.jsonFile(name)
    assert.equal(calls1.length, 2)
    assert.ok(calls1[0].url.startsWith(DATA_PREFIX + name + '?v=0.3-'))
    assert.ok(calls1[1].url.startsWith('./' + name + '?v=0.3-'))
    assert.equal(res1.fallback, calls1[1].url)
    for (const c of calls1) assert.equal(c.opts.cache, undefined)

    // 2. data and ./ both fail -> falls back to main
    const calls2 = []
    const ctx2 = {
      Date,
      Math,
      AbortSignal: { timeout: ms => ({ ms }) },
      fetch: async (url, opts) => {
        calls2.push({ url, opts })
        if (url.startsWith(DATA_PREFIX) || url.startsWith('./')) return { ok: false, status: 503 }
        return { ok: true, json: async () => ({ fallback: url }) }
      },
    }
    vm.runInNewContext(snippet, ctx2)
    const res2 = await ctx2.jsonFile(name)
    assert.equal(calls2.length, 3)
    assert.ok(calls2[0].url.startsWith(DATA_PREFIX + name + '?v=0.3-'))
    assert.ok(calls2[1].url.startsWith('./' + name + '?v=0.3-'))
    assert.ok(calls2[2].url.startsWith(MAIN_PREFIX + name + '?v=0.3-'))
    assert.equal(res2.fallback, calls2[2].url)
    for (const c of calls2) assert.equal(c.opts.cache, undefined)
  }
})
