import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const js = fs.readFileSync(fileURLToPath(new URL('../lab/lab.js', import.meta.url)), 'utf8')
const guardSrc = js.slice(0, js.indexOf('const $='))

test('enforceHttps upgrades plain HTTP on public hosts while preserving path, query and hash', () => {
  const calls = []
  const ctx = {}
  vm.runInNewContext(guardSrc, ctx)
  const loc = {
    protocol: 'http:',
    hostname: 'rblvnt.com',
    host: 'rblvnt.com',
    pathname: '/lab/',
    search: '?v=140',
    hash: '#connect=abc',
    replace: url => calls.push(url),
  }
  assert.equal(ctx.enforceHttps(loc), true)
  assert.deepEqual(calls, ['https://rblvnt.com/lab/?v=140#connect=abc'])
})

test('enforceHttps skips HTTPS, loopback hosts, and missing location', () => {
  const ctx = {}
  vm.runInNewContext(guardSrc, ctx)
  for (const loc of [
    null,
    { protocol: 'https:', hostname: 'rblvnt.com', host: 'rblvnt.com', pathname: '/lab/', search: '', hash: '' },
    { protocol: 'http:', hostname: 'localhost', host: 'localhost:8080', pathname: '/lab/', search: '', hash: '' },
    { protocol: 'http:', hostname: '127.0.0.1', host: '127.0.0.1:8080', pathname: '/lab/', search: '', hash: '' },
    { protocol: 'http:', hostname: '[::1]', host: '[::1]:8080', pathname: '/lab/', search: '', hash: '' },
  ]) {
    let called = false
    if (loc) loc.replace = () => { called = true }
    assert.equal(ctx.enforceHttps(loc), false)
    assert.equal(called, false)
  }
})
