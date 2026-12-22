import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const read = name => fs.readFileSync(fileURLToPath(new URL('../lab/' + name, import.meta.url)), 'utf8')
const html = read('index.html')
const js = read('lab.js')

test('lab/index.html documents per-account OAuth replacement and targeted + global disconnect controls', () => {
  assert.match(html, /replaces any existing OAuth connection for this account only/i)
  assert.ok(html.includes('id="pairList"'))
  assert.match(html, /id="disconnectPair"[^>]*>Disconnect all OAuth clients</)
})

test('lab/lab.js requires explicit DISCONNECT ALL confirmation for global revocation and supports targeted actor disconnect', async () => {
  const makeNode = (tag = 'div', textContent = '') => {
    const node = {
      tag,
      textContent,
      className: '',
      hidden: false,
      disabled: false,
      children: [],
      elements: {},
      append(...items) { this.children.push(...items) },
      replaceChildren(...items) { this.children = [...items] },
      scrollIntoView() {},
      querySelector() { return makeNode('button') },
      addEventListener() {},
      setAttribute() {},
    }
    return node
  }
  const nodes = {
    entry: makeNode('form'),
    filters: makeNode('form'),
    editor: Object.assign(makeNode('dialog'), { open: false }),
    pairList: makeNode('div'),
    msg: makeNode('p'),
    disconnectPair: makeNode('button'),
  }
  for (const name of ['title', 'note', 'why', 'tags', 'ref']) {
    nodes.entry.elements[name] = makeNode('input')
  }
  const calls = []
  let promptReply = null
  let confirmReply = false
  const win = {}
  win.self = win.top = win
  const ctx = {
    window: win,
    location: { hash: '', pathname: '/lab/', search: '', replace() {} },
    history: { replaceState() {} },
    document: {
      getElementById: id => (nodes[id] ??= makeNode('div')),
      querySelectorAll: () => [],
      createElement: tag => makeNode(tag),
    },
    URLSearchParams,
    prompt: () => promptReply,
    confirm: () => confirmReply,
    fetch: async (_, options) => {
      const body = JSON.parse(options.body)
      calls.push(body)
      const data = body.op === 'team'
        ? { members: [{ name: 'owner', role: 'owner' }, { name: 'oauth:chatgpt', role: 'delegate' }, { name: 'oauth:codex', role: 'delegate' }] }
        : { disconnected: true, scope: body.args.actor ? 'actor' : 'all', actor: body.args.actor }
      return { ok: true, headers: { get: () => 'application/json' }, json: async () => data }
    },
  }
  vm.runInNewContext(js + '\nthis.__setMe = v => { me = v }; this.__refreshPairs = refreshPairs', ctx)
  ctx.__setMe({ name: 'owner', role: 'owner' })

  // 1. Global revocation requires exact DISCONNECT ALL confirmation.
  promptReply = null
  await nodes.disconnectPair.onclick()
  promptReply = 'disconnect all'
  await nodes.disconnectPair.onclick()
  assert.equal(calls.length, 0)

  promptReply = 'DISCONNECT ALL'
  await nodes.disconnectPair.onclick()
  assert.equal(calls[0].op, 'disconnect')
  assert.deepEqual(calls[0].args, {})

  // 2. Targeted disconnect sends { actor } for the chosen OAuth client only.
  calls.length = 0
  await ctx.__refreshPairs()
  assert.equal(nodes.pairList.children.length, 2)
  const codexRow = nodes.pairList.children.find(r => r.textContent.includes('oauth:codex'))
  assert.ok(codexRow, 'missing oauth:codex row')
  const codexBtn = codexRow.children.find(c => c.tag === 'button')
  assert.ok(codexBtn, 'missing Disconnect button')

  confirmReply = false
  await codexBtn.onclick()
  assert.equal(calls.filter(c => c.op.startsWith('disconnect')).length, 0)

  confirmReply = true
  await codexBtn.onclick()
  const disc = calls.filter(c => c.op.startsWith('disconnect'))
  assert.equal(disc.length, 1)
  assert.equal(disc[0].op, 'disconnect_actor')
  assert.equal(nodes.msg.textContent, 'Disconnected oauth:codex.')
  assert.deepEqual(disc[0].args, { actor: 'oauth:codex' })
})
