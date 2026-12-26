import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import zlib from 'node:zlib'

const read = rel => fs.readFileSync(new URL('../' + rel, import.meta.url), 'utf8')
const exists = rel => fs.existsSync(new URL('../' + rel, import.meta.url))

const EXTERNAL_HTTP_RE = /https?:\/\/(?!www\.w3\.org\/(?:2000\/svg|1999\/xlink)(?:["'\s>]|$))/i
const EXTERNAL_VECTOR_REF_RE = /(?:xlink:href|href|src)\s*=\s*["'](?!#)/i
const EXTERNAL_EMBEDDED_REF_RE = /(?:xlink:href|href|src)\s*=\s*["'](?!#|data:image\/)/i
const EXTERNAL_CSS_URL_RE = /url\(\s*["']?(?!#)/i
const SCRIPT_TAG_RE = /<script\b/i

const VERIFIED_EMBEDDED_SHA256 = Object.freeze({
  'hyperfunflation/assets/coming-soon.svg': 'fd318a595a44ac6bccbaff613b2679abafb1eaaf593c0dda94a0b7e285d3350e',
  'hyperfunflation/assets/brick-wall.svg': 'b8d495844d778bdcc1e8aa83dcf13129a9617417878265283ac04e8809919d1f',
  'hyperfunflation/assets/viper-island-slots.svg': 'e69e516b2d6f77e2a7ee2b1beebdf8e9dac71a9ab1a4b04a6022160b60d9d941',
  'hyperfunflation/assets/luxury-waitlist-dark.svg': '6514ce4e87ad5be12f902c5a9eeed3c1578989ef64ad289b081bc6e2c3ba4339',
  'hyperfunflation/assets/glitch-revenge-blackjack.svg': '759ae0ddfe675a909a89ceab331e59744d3d713572d966190c78d04d558d517b',
})

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function validatePng(buf, rel) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  assert.ok(buf.length > 33 && buf.subarray(0, 8).equals(sig), `invalid PNG signature in ${rel}`)
  let offset = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  let sawIend = false
  const idatParts = []

  while (offset < buf.length) {
    assert.ok(offset + 12 <= buf.length, `truncated PNG chunk header in ${rel}`)
    const len = buf.readUInt32BE(offset)
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii')
    assert.ok(offset + 12 + len <= buf.length, `truncated PNG chunk ${type} in ${rel}`)
    const data = buf.subarray(offset + 8, offset + 8 + len)
    const expectedCrc = buf.readUInt32BE(offset + 8 + len)
    const actualCrc = crc32(buf.subarray(offset + 4, offset + 8 + len))
    assert.equal(actualCrc, expectedCrc, `corrupt PNG CRC-32 in chunk ${type} of ${rel}`)

    if (type === 'IHDR') {
      assert.equal(len, 13, `invalid IHDR length in ${rel}`)
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
    } else if (type === 'IDAT') {
      idatParts.push(data)
    } else if (type === 'IEND') {
      assert.equal(len, 0, `non-empty IEND chunk in ${rel}`)
      sawIend = true
      assert.equal(offset + 12, buf.length, `trailing bytes after IEND in ${rel}`)
    }
    offset += 12 + len
  }

  assert.ok(width > 0 && height > 0, `missing PNG IHDR dimensions in ${rel}`)
  assert.ok(sawIend, `missing PNG IEND chunk in ${rel}`)
  assert.ok(idatParts.length > 0, `missing PNG IDAT payload in ${rel}`)

  const inflated = zlib.inflateSync(Buffer.concat(idatParts))
  const channelsByColorType = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }
  const channels = channelsByColorType[colorType]
  assert.ok(channels && bitDepth === 8, `unsupported PNG format (depth=${bitDepth}, colorType=${colorType}) in ${rel}`)
  const expectedScanlineBytes = height * (1 + width * channels)
  assert.equal(inflated.length, expectedScanlineBytes, `corrupt PNG scanline byte count in ${rel}`)
  return { width, height }
}

function validateJpeg(buf, rel) {
  assert.ok(buf.length > 100, `truncated JPEG in ${rel}`)
  assert.ok(buf[0] === 0xff && buf[1] === 0xd8, `missing JPEG SOI marker in ${rel}`)
  assert.ok(buf[buf.length - 2] === 0xff && buf[buf.length - 1] === 0xd9, `missing JPEG EOI marker in ${rel}`)

  let pos = 2
  let width = 0
  let height = 0
  let sawSof = false
  let sawSos = false
  let reachedEoi = false

  while (pos < buf.length) {
    assert.equal(buf[pos], 0xff, `expected JPEG marker 0xFF at offset ${pos} in ${rel}`)
    while (pos < buf.length && buf[pos] === 0xff) pos++
    assert.ok(pos < buf.length, `truncated JPEG marker in ${rel}`)
    const marker = buf[pos++]

    if (marker === 0xd9) {
      reachedEoi = true
      assert.equal(pos, buf.length, `premature JPEG EOI before EOF in ${rel}`)
      break
    }
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      continue
    }

    assert.ok(pos + 2 <= buf.length, `truncated JPEG segment length in ${rel}`)
    const segLen = buf.readUInt16BE(pos)
    assert.ok(segLen >= 2 && pos + segLen <= buf.length, `out-of-bounds JPEG segment 0xFF${marker.toString(16)} in ${rel}`)

    const isSof = (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    )
    if (isSof) {
      assert.ok(segLen >= 8, `truncated JPEG SOF segment in ${rel}`)
      height = buf.readUInt16BE(pos + 3)
      width = buf.readUInt16BE(pos + 5)
      sawSof = true
    }

    pos += segLen

    if (marker === 0xda) {
      sawSos = true
      while (pos < buf.length) {
        if (buf[pos] !== 0xff) {
          pos++
          continue
        }
        while (pos < buf.length && buf[pos] === 0xff) pos++
        assert.ok(pos < buf.length, `truncated JPEG entropy stream in ${rel}`)
        const next = buf[pos]
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
          pos++
          continue
        }
        if (next === 0xd9) {
          reachedEoi = true
          assert.equal(pos + 1, buf.length, `trailing bytes after JPEG EOI in ${rel}`)
          pos++
          break
        }
        assert.fail(`corrupt JPEG marker 0xFF${next.toString(16)} inside scan data of ${rel}`)
      }
      break
    }
  }

  assert.ok(sawSof && width > 0 && height > 0, `missing JPEG SOF dimensions in ${rel}`)
  assert.ok(sawSos, `missing JPEG SOS scan in ${rel}`)
  assert.ok(reachedEoi, `JPEG scan did not terminate cleanly at EOI in ${rel}`)
  return { width, height }
}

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

test('hyperfunflation embedded-image SVGs are self-contained with strict base64, binary PNG/JPEG, and SHA-256 integrity (#236)', () => {
  for (const [rel, expectedSha256] of Object.entries(VERIFIED_EMBEDDED_SHA256)) {
    assert.ok(exists(rel), `missing embedded asset ${rel}`)
    const raw = read(rel).trim()
    assert.ok(raw.startsWith('<svg ') && raw.includes('data:image/') && raw.endsWith('</svg>'), `invalid self-contained embedded SVG: ${rel}`)
    assert.doesNotMatch(raw, SCRIPT_TAG_RE, `SVG must not contain <script>: ${rel}`)
    assert.doesNotMatch(raw, EXTERNAL_HTTP_RE, `SVG must not reference external HTTP(S) URLs: ${rel}`)
    assert.doesNotMatch(raw, EXTERNAL_EMBEDDED_REF_RE, `embedded SVG must only reference data:image/ or #fragments: ${rel}`)
    assert.doesNotMatch(raw, EXTERNAL_CSS_URL_RE, `SVG url() references must be local #fragments: ${rel}`)

    const dataMatch = raw.match(/data:image\/(jpeg|png);base64,([^"'\s]+)/)
    assert.ok(dataMatch, `missing base64 image payload in ${rel}`)
    const [, format, b64] = dataMatch
    assert.equal(b64.length % 4, 0, `invalid base64 length (mod 4 !== 0) in ${rel}`)
    assert.match(b64, /^[A-Za-z0-9+/]+={0,2}$/, `invalid base64 alphabet in ${rel}`)
    const decoded = Buffer.from(b64, 'base64')
    assert.equal(decoded.toString('base64'), b64, `non-canonical base64 round-trip in ${rel}`)

    const actualSha256 = createHash('sha256').update(decoded).digest('hex')
    assert.equal(actualSha256, expectedSha256, `decoded binary SHA-256 mismatch in ${rel}`)

    const dims = format === 'png' ? validatePng(decoded, rel) : validateJpeg(decoded, rel)
    const svgW = raw.match(/<svg\b[^>]*\bwidth="(\d+)"/)
    const svgH = raw.match(/<svg\b[^>]*\bheight="(\d+)"/)
    assert.ok(svgW && svgH, `missing width/height attributes on <svg> in ${rel}`)
    assert.equal(Number(svgW[1]), dims.width, `SVG width mismatch with decoded ${format} in ${rel}`)
    assert.equal(Number(svgH[1]), dims.height, `SVG height mismatch with decoded ${format} in ${rel}`)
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
