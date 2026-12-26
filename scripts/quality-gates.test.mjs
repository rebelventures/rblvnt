import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))

function listFiles(dir, exts, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) listFiles(full, exts, out)
    else if (exts.includes(path.extname(entry.name).toLowerCase())) out.push(full)
  }
  return out
}

test('Gate 1: all tracked public JSON files parse cleanly (#204)', () => {
  const jsonTargets = [
    'server.json',
    '.well-known/ai-catalog.json',
    'lab/context.json',
    'lab/open-work.json',
    'lab/journal.json',
    'lab/service-research-registry.json',
    'agents/examples.json',
    'risk/thrust.json',
    'risk/snapshot.json',
    'movies/catalog.json',
  ]
  let checked = 0
  for (const rel of jsonTargets) {
    const full = path.join(ROOT, rel)
    if (!fs.existsSync(full)) continue
    assert.doesNotThrow(() => JSON.parse(fs.readFileSync(full, 'utf8')), `${rel} must be valid JSON`)
    checked++
  }
  assert.ok(checked >= 5, 'expected core public JSON files to be checked')
})

test('Gate 2: no live credentials, private keys, or Lab OAuth tokens committed to public files (#204)', () => {
  const scanExts = ['.html', '.js', '.mjs', '.css', '.json', '.py', '.md', '.yml', '.yaml', '.ps1', '.txt']
  const files = listFiles(ROOT, scanExts)
  const patterns = [
    { name: 'GitHub classic PAT', re: /\bghp_[A-Za-z0-9]{36}\b/ },
    { name: 'GitHub fine-grained PAT', re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
    { name: 'PEM private key', re: new RegExp('-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE ' + 'KEY-----') },
    { name: 'Lab OAuth bearer token', re: /\bl[ar]_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i },
    { name: 'Hardcoded Cloudflare token assignment', re: /CF_RO_STEVE_TOKEN\s*[:=]\s*['"][A-Za-z0-9_-]{30,}['"]/ },
  ]
  const findings = []
  for (const full of files) {
    const rel = path.relative(ROOT, full).replaceAll('\\', '/')
    if (rel === 'scripts/quality-gates.test.mjs') continue
    const text = fs.readFileSync(full, 'utf8')
    for (const p of patterns) {
      if (p.re.test(text)) findings.push(`${rel}: matched ${p.name}`)
    }
  }
  assert.deepEqual(findings, [], 'Secret scan findings:\n' + findings.join('\n'))
})

test('Gate 3: all JS/MJS modules in scripts/, lab/, and risk/ pass Node syntax verification (#204)', () => {
  const dirs = ['scripts', 'lab', 'risk'].map(d => path.join(ROOT, d))
  const jsFiles = dirs.flatMap(d => listFiles(d, ['.js', '.mjs']))
  assert.ok(jsFiles.length >= 10, 'expected JS/MJS files to syntax-check')
  for (const full of jsFiles) {
    const rel = path.relative(ROOT, full).replaceAll('\\', '/')
    assert.doesNotThrow(
      () => execFileSync(process.execPath, ['--check', full], { stdio: 'pipe' }),
      `Syntax check failed for ${rel}`
    )
  }
})

test('Gate 4: HTML baseline hygiene, mixed-content guard, and Lab CSP integrity (#204)', () => {
  const htmlFiles = listFiles(ROOT, ['.html'])
  assert.ok(htmlFiles.length >= 5, 'expected HTML pages in repo')
  for (const full of htmlFiles) {
    const rel = path.relative(ROOT, full).replaceAll('\\', '/')
    const html = fs.readFileSync(full, 'utf8')
    assert.match(html, /^\s*<!doctype html>/i, `${rel} missing <!doctype html>`)
    assert.match(html, /<meta\s+charset=["']?utf-8["']?/i, `${rel} missing UTF-8 meta charset`)
    assert.match(html, /<meta\s+name=["']viewport["']/i, `${rel} missing viewport meta`)
    assert.doesNotMatch(
      html,
      /<(?:script|link)\b[^>]*\b(?:src|href)=["']http:\/\/(?!127\.0\.0\.1|localhost)/i,
      `${rel} must not load insecure http:// script or stylesheet assets`
    )
  }

  const labHtml = fs.readFileSync(path.join(ROOT, 'lab/index.html'), 'utf8')
  assert.match(labHtml, /Content-Security-Policy/, 'lab/index.html missing CSP header')
  assert.match(labHtml, /default-src 'self'/, 'lab/index.html CSP must lock default-src')
  assert.match(labHtml, /object-src 'none'/, 'lab/index.html CSP must disable object-src')
  assert.match(labHtml, /form-action 'none'/, 'lab/index.html CSP must disable form-action')

  for (const page of ['lab/index.html', 'risk/index.html', 'movies/index.html']) {
    const html = fs.readFileSync(path.join(ROOT, page), 'utf8')
    const blanks = html.match(/<a\b[^>]*target=["']_blank["'][^>]*>/gi) || []
    for (const tag of blanks) {
      assert.match(tag, /\brel=["'][^"']*\bnoopener\b[^"']*["']/i, `${page} target=_blank link missing rel=noopener: ${tag}`)
    }
  }
})

test('Gate 5: GitHub Actions workflows enforce least privilege, timeouts, and PR test gate (#204/#129)', () => {
  const wfDir = path.join(ROOT, '.github/workflows')
  if (!fs.existsSync(wfDir)) return
  const workflows = listFiles(wfDir, ['.yml', '.yaml'])
  assert.ok(workflows.length >= 1, 'expected GitHub Actions workflows')

  for (const full of workflows) {
    const rel = path.relative(ROOT, full).replaceAll('\\', '/')
    const yaml = fs.readFileSync(full, 'utf8')
    assert.match(yaml, /^permissions:/m, `${rel} must explicitly declare permissions`)
    assert.match(yaml, /^\s+timeout-minutes:\s*\d+/m, `${rel} must declare timeout-minutes on jobs`)
    assert.doesNotMatch(yaml, /^\s*pull_request_target\s*:/m, `${rel} must not use unsafe pull_request_target trigger`)
    assert.doesNotMatch(
      yaml,
      /\$\{\{\s*github\.event\.(?:issue|pull_request|comment|review|discussion)\.(?:title|body)\s*\}\}/,
      `${rel} must not interpolate untrusted GitHub event text directly into shell commands`
    )
  }

  const testWfPath = path.join(wfDir, 'test.yml')
  if (fs.existsSync(testWfPath)) {
    const testWf = fs.readFileSync(testWfPath, 'utf8')
    assert.match(testWf, /pull_request:/, 'test.yml must trigger on pull_request')
    assert.match(testWf, /contents:\s*read/, 'test.yml must keep read-only contents permission')
  }
})

test('Gate 6: #129 runbook mandates zero-bypass default, observed check names, and 4-publisher migration/rollback plan', () => {
  const doc = fs.readFileSync(path.join(ROOT, 'scripts', 'quality-gates.md'), 'utf8')
  assert.match(doc, /\*\*`main-tests`\*\*/, 'runbook must document exact main required check name')
  assert.match(doc, /\*\*`worker-tests`\*\*/, 'runbook must document exact rblvnt.agents required check name')
  assert.match(doc, /zero bypass actors/i, 'runbook must require zero bypass actors')
  assert.doesNotMatch(doc, /Bypass list:/i, 'runbook must not recommend a Ruleset bypass list')
  assert.doesNotMatch(doc, /optionally Repository Admin/i, 'runbook must not recommend optional admin bypass')
  for (const wf of ['risk.yml', 'thrust.yml', 'apocalypse.yml', 'storefront.yml']) {
    assert.ok(doc.includes(wf), `runbook must include migration and rollback plan for ${wf}`)
  }
  assert.match(doc, /Rollback Procedure/i, 'runbook must include rollback procedures')
})
