import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const read = rel => fs.readFileSync(new URL('../' + rel, import.meta.url), 'utf8')
const exists = rel => fs.existsSync(new URL('../' + rel, import.meta.url))

const EXTERNAL_HTTP_RE = /https?:\/\/(?!www\.w3\.org\/(?:2000\/svg|1999\/xlink)(?:["'\s>]|$))/i
const EXTERNAL_VECTOR_REF_RE = /(?:xlink:href|href|src)\s*=\s*["'](?!#)/i
const EXTERNAL_EMBEDDED_REF_RE = /(?:xlink:href|href|src)\s*=\s*["'](?!#|data:image\/)/i
const EXTERNAL_CSS_URL_RE = /url\(\s*["']?(?!#)/i
const SCRIPT_TAG_RE = /<script\b/i

test('hyperfunflation landing page includes required core files (#236)', () => {
  for (const rel of [
    'hyperfunflation/index.html',
    'hyperfunflation/styles.css',
    'hyperfunflation/app.js',
    'hyperfunflation/favicon.svg',
    'hyperfunflation/robots.txt',
    'hyperfunflation/sitemap.xml',
    'hyperfunflation/README.md',
  ]) {
    assert.ok(exists(rel), `missing required file ${rel}`)
  }
})

test('hyperfunflation pure-vector logo and favicon SVGs contain scalable paths and zero raster or external refs (#236, #270)', () => {
  const pureVectorAssets = [
    'hyperfunflation/assets/logo.svg',
    'hyperfunflation/favicon.svg',
  ]
  for (const rel of pureVectorAssets) {
    assert.ok(exists(rel), `missing pure-vector asset ${rel}`)
    const raw = read(rel).trim()
    assert.ok(raw.startsWith('<svg ') && raw.endsWith('</svg>'), `invalid SVG wrapper: ${rel}`)
    assert.ok(raw.includes('<path '), `pure-vector SVG missing <path> geometry: ${rel}`)
    assert.ok(!raw.includes('data:image/'), `pure-vector SVG must not embed raster data:image/: ${rel}`)
    assert.doesNotMatch(raw, /<image\b/i, `pure-vector SVG must not contain <image> elements: ${rel}`)
    assert.doesNotMatch(raw, SCRIPT_TAG_RE, `SVG must not contain <script>: ${rel}`)
    assert.doesNotMatch(raw, EXTERNAL_HTTP_RE, `SVG must not reference external HTTP(S) URLs: ${rel}`)
    assert.doesNotMatch(raw, EXTERNAL_VECTOR_REF_RE, `pure-vector SVG must only use local #fragment refs: ${rel}`)
    assert.doesNotMatch(raw, EXTERNAL_CSS_URL_RE, `SVG url() references must be local #fragments: ${rel}`)
  }
})

test('hyperfunflation embedded-image SVGs are self-contained with zero external refs (#236)', () => {
  const embeddedAssets = [
    'hyperfunflation/assets/coming-soon.svg',
    'hyperfunflation/assets/brick-wall.svg',
    'hyperfunflation/assets/viper-island-slots.svg',
    'hyperfunflation/assets/luxury-waitlist-dark.svg',
    'hyperfunflation/assets/glitch-revenge-blackjack.svg',
  ]
  for (const rel of embeddedAssets) {
    assert.ok(exists(rel), `missing embedded asset ${rel}`)
    const raw = read(rel).trim()
    assert.ok(raw.startsWith('<svg ') && raw.includes('data:image/') && raw.endsWith('</svg>'), `invalid self-contained embedded SVG: ${rel}`)
    assert.doesNotMatch(raw, SCRIPT_TAG_RE, `SVG must not contain <script>: ${rel}`)
    assert.doesNotMatch(raw, EXTERNAL_HTTP_RE, `SVG must not reference external HTTP(S) URLs: ${rel}`)
    assert.doesNotMatch(raw, EXTERNAL_EMBEDDED_REF_RE, `embedded SVG must only reference data:image/ or #fragments: ${rel}`)
    assert.doesNotMatch(raw, EXTERNAL_CSS_URL_RE, `SVG url() references must be local #fragments: ${rel}`)
  }
})

test('hyperfunflation landing page has zero Drive hotlinks or third-party runtime asset URLs (#236)', () => {
  const html = read('hyperfunflation/index.html')
  assert.doesNotMatch(html, /drive\.google\.com/, 'index.html must not hotlink Google Drive')
  assert.doesNotMatch(html, /(?:src|href)="https?:\/\/(?!hyperfunflation\.com\/)/, 'index.html must not load third-party runtime assets')
  for (const rel of ['hyperfunflation/styles.css', 'hyperfunflation/app.js']) {
    const content = read(rel)
    assert.doesNotMatch(content, /drive\.google\.com/, `${rel} must not hotlink Google Drive`)
    assert.doesNotMatch(content, /https?:\/\//, `${rel} must not depend on third-party runtime URLs`)
  }
})

test('hyperfunflation landing page preserves reference order, TM marks, nav, footer, and no email signup (#236)', () => {
  const html = read('hyperfunflation/index.html')
  const js = read('hyperfunflation/app.js')
  for (const label of ['Games', 'Wallpapers', 'About Us', 'Connect']) {
    assert.ok(html.includes(`>${label}<`), `missing nav item ${label}`)
  }

  for (const m of html.matchAll(/href="#([^"]+)"/g)) {
    const id = m[1]
    assert.ok(html.includes(`id="${id}"`), `broken internal anchor #${id}`)
  }

  const viper = html.indexOf('Viper Island Slots&trade;')
  const luxury = html.indexOf('Luxury Waitlist: Texas Hold&rsquo;em&trade;')
  const glitch = html.indexOf('Glitch&rsquo;s Revenge: Blackjack&trade;')
  assert.ok(viper > 0 && luxury > viper && glitch > luxury, 'cards must appear in approved reference order with TM marks')

  assert.ok(js.includes('Viper Island Slots™'), 'dialog title missing TM for Viper Island Slots')
  assert.ok(js.includes('Luxury Waitlist: Texas Hold’em™'), 'dialog title missing TM for Luxury Waitlist')
  assert.ok(js.includes('Glitch’s Revenge: Blackjack™'), 'dialog title missing TM for Glitch’s Revenge')

  assert.match(html, /class="game-card__tag">Slots</)
  assert.match(html, /class="game-card__tag">Poker</)
  assert.match(html, /class="game-card__tag">Blackjack</)
  assert.match(html, /&copy;\s*2026 HYPERFUNFLATION&trade; STUDIO &bull; ALL RIGHTS RESERVED/)
  assert.doesNotMatch(html, /<form\b|type="email"/, 'no email signup in coming-soon placeholder')
})

test('hyperfunflation landing page includes SEO metadata, JSON-LD, robots.txt, and sitemap.xml for hyperfunflation.com (#236)', () => {
  const html = read('hyperfunflation/index.html')
  const robots = read('hyperfunflation/robots.txt')
  const sitemap = read('hyperfunflation/sitemap.xml')

  assert.match(html, /<link rel="canonical" href="https:\/\/hyperfunflation\.com\/">/)
  assert.match(html, /<meta name="robots" content="index, follow/)
  assert.match(html, /<meta property="og:url" content="https:\/\/hyperfunflation\.com\/">/)
  assert.match(html, /<meta property="og:title" content="[^"]+">/)
  assert.match(html, /<meta property="og:description" content="[^"]+">/)
  assert.match(html, /<meta name="twitter:card" content="summary">/)
  assert.match(html, /<meta name="twitter:title" content="[^"]+">/)

  const ldMatch = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)
  assert.ok(ldMatch, 'missing JSON-LD script')
  const ld = JSON.parse(ldMatch[1])
  assert.equal(ld['@context'], 'https://schema.org')
  assert.equal(ld['@graph'].length, 3)

  assert.match(robots, /Sitemap:\s*https:\/\/hyperfunflation\.com\/sitemap\.xml/)
  assert.match(sitemap, /<loc>https:\/\/hyperfunflation\.com\/<\/loc>/)
})

test('hyperfunflation landing page meets baseline accessibility and reduced-motion requirements (#236)', () => {
  const html = read('hyperfunflation/index.html')
  const css = read('hyperfunflation/styles.css')
  assert.match(html, /<html lang="en">/)
  assert.match(html, /<meta name="description" content="[^"]{20,}">/)
  assert.match(html, /class="skip-link"/)
  assert.match(html, /<header\b/)
  assert.match(html, /<main\b/)
  assert.match(html, /<footer\b/)
  assert.match(html, /<h1\b/)
  assert.match(html, /<dialog\b[^>]*aria-labelledby=/)
  assert.match(css, /prefers-reduced-motion/)
  assert.match(css, /@media\s*\(max-width:\s*860px\)/)
  assert.match(css, /overflow-x:\s*clip/)
})

test('hyperfunflation README enforces domain verification and Pages binding before Porkbun DNS traffic cutover (#236)', () => {
  const readme = read('hyperfunflation/README.md')
  assert.match(readme, /root `CNAME` \(`rblvnt\.com`\) intact/i, 'README must preserve root rblvnt.com CNAME')
  assert.match(readme, /https:\/\/rblvnt\.com\/hyperfunflation\//, 'README must distinguish subpath preview')
  const idxVerify = readme.search(/Verify domain ownership in GitHub first/i)
  const idxBind = readme.search(/Create, deploy, and bind the dedicated GitHub Pages origin/i)
  const idxDns = readme.search(/Point live traffic in Porkbun DNS/i)
  assert.ok(idxVerify > 0 && idxBind > idxVerify && idxDns > idxBind, 'README must order ownership verification -> Pages binding -> DNS traffic cutover')
  assert.match(readme, /_github-pages-challenge-/i, 'README must document GitHub verification TXT record')
})
