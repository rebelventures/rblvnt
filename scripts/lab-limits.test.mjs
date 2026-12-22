import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const read = name => fs.readFileSync(fileURLToPath(new URL('../lab/' + name, import.meta.url)), 'utf8')
const html = read('index.html')
const js = read('lab.js')
const css = read('lab.css')

test('editor fields remove silent maxlength and match the documented limits', () => {
  const expected = { title: 120, note: 2000, why: 400, tags: 160, ref: 300 }
  const sandbox = {}
  vm.runInNewContext(js.slice(js.indexOf('const FIELD_LIMITS='), js.indexOf('let token=')) + '\nthis.limits=FIELD_LIMITS', sandbox)
  assert.deepEqual(Object.fromEntries(sandbox.limits), expected)
  const editorHtml = html.slice(html.indexOf('<dialog id="editor">'))
  for (const [name, max] of Object.entries(expected)) {
    const tag = editorHtml.match(new RegExp(`<[^>]*name="${name}"[^>]*>`))?.[0]
    assert.ok(tag, `missing editor field ${name}`)
    assert.ok(!/maxlength=/i.test(tag), `${name} must not silently clip with maxlength`)
    assert.ok(tag.includes(`data-max="${max}"`), `${name} missing data-max="${max}"`)
    assert.ok(tag.includes(`aria-describedby="count-${name}"`), `${name} missing aria-describedby`)
    assert.ok(editorHtml.includes(`id="count-${name}"`), `missing counter badge count-${name}`)
  }
  assert.match(html, /lab\.css\?v=\d+/)
  assert.match(html, /lab\.js\?v=\d+/)
  assert.match(css, /\.count\.warn/)
})

test('counter and limit validator handle exact boundary, overflow, and CRLF newlines', () => {
  const fnStart = js.indexOf('const FIELD_LIMITS=')
  const fnEnd = js.indexOf('let token=')
  assert.ok(fnStart > 0 && fnEnd > fnStart)

  const inputs = {}
  const badges = {}
  const makeEl = () => {
    const classes = new Set()
    const attrs = {}
    return {
      value: '',
      textContent: '',
      classList: {
        toggle: (k, yes) => (yes ? classes.add(k) : classes.delete(k)),
        has: k => classes.has(k),
      },
      setAttribute: (k, v) => { attrs[k] = v },
      getAttribute: k => attrs[k],
    }
  }
  for (const name of ['title', 'note', 'why', 'tags', 'ref']) {
    inputs[name] = makeEl()
    badges['count-' + name] = makeEl()
  }
  const ctx = {
    form: { elements: inputs },
    $: id => badges[id],
  }
  vm.runInNewContext(js.slice(fnStart, fnEnd), ctx)

  // Exact 2000-char boundary passes (with warn threshold active)
  inputs.note.value = 'a'.repeat(2000)
  ctx.updateAllCounts()
  assert.equal(badges['count-note'].textContent, [(2000).toLocaleString(), (2000).toLocaleString()].join(" / "))
  assert.equal(badges['count-note'].classList.has('warn'), true)
  assert.equal(inputs.note.getAttribute('aria-invalid'), 'false')
  assert.equal(ctx.checkLimits({ note: inputs.note.value }).length, 0)

  // CRLF newlines normalize to LF so 1980 chars + 20 CRLFs = 2000 (not 2020)
  const crlfNote = 'a'.repeat(1980) + '\r\n'.repeat(20)
  inputs.note.value = crlfNote
  ctx.updateCount('note', 2000)
  assert.equal(badges['count-note'].textContent, [(2000).toLocaleString(), (2000).toLocaleString()].join(" / "))
  assert.equal(ctx.checkLimits({ note: crlfNote }).length, 0)

  // 2001 chars flags exact overflow without silent truncation
  inputs.note.value = 'a'.repeat(2001)
  inputs.title.value = 't'.repeat(125)
  ctx.updateAllCounts()
  assert.equal(badges['count-note'].textContent, [(2001).toLocaleString(), (2000).toLocaleString()].join(" / ") + " (+1 over)")
  assert.equal(inputs.note.getAttribute('aria-invalid'), 'true')
  assert.equal(inputs.note.value.length, 2001)
  const problems = ctx.checkLimits({ title: inputs.title.value, note: inputs.note.value })
  assert.equal(problems.length, 2)
  assert.match(problems[0], /Title is 5 over the 120-character limit/)
  assert.match(problems[1], /Note is 1 over the .+-character limit/)
})

test('submit preserves overflow, then sends an exact-limit multiline note once', async () => {
  const fields = { title: 120, note: 2000, why: 400, tags: 160, ref: 300 }
  const nodes = { filters: { querySelector: () => ({}) }, editor: { open: true }, entry: { elements: {} } }
  const calls = []
  for (const [name, limit] of Object.entries(fields)) {
    nodes.entry.elements[name] = { value: 'a'.repeat(limit + 1), addEventListener() {} }
  }
  const ctx = {
    location: { protocol: 'https:', hash: '' }, URLSearchParams,
    window: {}, document: { getElementById: id => nodes[id] ??= {}, querySelectorAll: () => [] },
    FormData: class {
      constructor(form) {
        return Object.entries(form.elements).map(([k, input]) => [k, input.value])
      }
    },
    fetch: async (_, options) => {
      calls.push(JSON.parse(options.body))
      throw Error('stop after capture')
    }
  }
  vm.runInNewContext(js, ctx)
  const submit = () => nodes.entry.onsubmit({ preventDefault() {} })
  await submit()
  assert.equal(calls.length, 0)
  assert.equal(nodes.error.textContent.match(/ is 1 over/g)?.length, 5)
  for (const [name, limit] of Object.entries(fields)) {
    const input = nodes.entry.elements[name]
    assert.equal(input.value.length, limit + 1)
    input.value = input.value.slice(0, limit)
  }
  nodes.entry.elements.note.value = 'a'.repeat(1980) + '\r\n'.repeat(20)
  await submit()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].args.note, 'a'.repeat(1980) + '\n'.repeat(20))
})
