import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const read = rel => fs.readFileSync(new URL('../' + rel, import.meta.url), 'utf8')

test('toolbox/index.html includes a semantic h1 landmark (#134/K-17)', () => {
  const html = read('toolbox/index.html')
  assert.match(html, /<h1\b[^>]*>Toolbox Utilities<\/h1>/)
})

test('connections/index.html includes a meta description (#134/K-17)', () => {
  const html = read('connections/index.html')
  assert.match(html, /<meta name="description" content="[^"]{20,}">/)
})

test('audited subpages include canonical link tags (#134/K-17)', () => {
  const expected = {
    'toolbox/index.html': 'https://rblvnt.com/toolbox/',
    'connections/index.html': 'https://rblvnt.com/connections/',
    'field-tools.html': 'https://rblvnt.com/field-tools.html',
    'movies/index.html': 'https://rblvnt.com/movies/',
    'observatory/index.html': 'https://rblvnt.com/observatory/',
  }
  for (const [file, url] of Object.entries(expected)) {
    const html = read(file)
    assert.ok(html.includes(`<link rel="canonical" href="${url}">`), `${file} missing canonical ${url}`)
  }
})

test('all pages with CSS animations or transitions include prefers-reduced-motion (#134/K-17)', () => {
  const pages = [
    'index.html',
    'toolbox/index.html',
    'observatory/index.html',
    'field-tools.html',
    'movies/index.html',
    'connections/index.html',
    'astronomy.html',
    'watch-setter.html',
    'bitcoin/index.html',
    'turning/index.html',
    'risk/index.html',
    'store/index.html',
    'community/index.html',
    'terminal/index.html',
    'agents/index.html',
  ]
  for (const file of pages) {
    const html = read(file)
    const hasCssMotion = /@keyframes|animation\s*:|transition\s*:|scroll-behavior\s*:\s*smooth/.test(html)
    if (hasCssMotion) {
      assert.match(html, /prefers-reduced-motion/, `${file} has CSS motion without prefers-reduced-motion guard`)
    }
  }
})
