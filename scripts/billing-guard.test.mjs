import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const workflowsDir = path.join(root, '.github', 'workflows')

const ALLOWED_RUNNERS = new Set(['ubuntu-latest', 'ubuntu-24.04', 'ubuntu-22.04'])
const MAX_TIMEOUT_MINUTES = 15

function stripInlineComment(raw) {
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (ch === "'" && !inDouble) inSingle = !inSingle
    else if (ch === '"' && !inSingle) inDouble = !inDouble
    else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trim()
    }
  }
  return raw.trim()
}

function unquoteScalar(raw) {
  const s = stripInlineComment(raw)
  if ((s.startsWith("'") && s.endsWith("'") && s.length >= 2) ||
      (s.startsWith('"') && s.endsWith('"') && s.length >= 2)) {
    return s.slice(1, -1).trim()
  }
  return s
}

function validateCronExpression(file, rawExpr) {
  const cleaned = stripInlineComment(rawExpr)
  assert.ok(cleaned.length > 0, `${file}: empty cron expression (fail-closed)`)
  assert.ok(!/^[|>\[{]/.test(cleaned), `${file}: unsupported non-scalar cron syntax "${cleaned}" (fail-closed)`)
  assert.ok(!cleaned.includes('${{'), `${file}: dynamic cron expression "${cleaned}" is not permitted (fail-closed)`)
  const expr = unquoteScalar(cleaned)
  const fields = expr.split(/\s+/)
  assert.equal(fields.length, 5, `${file}: invalid 5-field cron "${expr}"`)
  assert.match(
    fields[0],
    /^(?:[0-9]|[1-5][0-9])$/,
    `${file}: cron "${expr}" must pin minute field to a single integer 0-59 (no sub-hourly schedules)`
  )
  assert.match(
    fields[1],
    /^(?:\*\/(?:[6-9]|1[0-9]|2[0-4])|[0-9]|1[0-9]|2[0-3])$/,
    `${file}: cron "${expr}" exceeds free-tier schedule frequency (hour field must be fixed 0-23 or >=6h step */6..*/24)`
  )
}

function parseLogicalYamlLines(file, text) {
  const rawLines = text.replace(/\r\n/g, '\n').split('\n')
  const out = []
  let blockScalarIndent = null

  for (let idx = 0; idx < rawLines.length; idx++) {
    const raw = rawLines[idx]
    const trimmed = raw.trim()
    if (blockScalarIndent !== null) {
      if (trimmed.length === 0) continue
      const curIndent = raw.match(/^ */)[0].length
      if (curIndent > blockScalarIndent) continue
      blockScalarIndent = null
    }
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue
    assert.ok(!/^ *\t/.test(raw), `${file}:${idx + 1}: unsupported tab indentation (fail-closed)`)
    const indent = raw.match(/^ */)[0].length
    assert.ok(!(indent === 0 && trimmed === '---' && out.length > 0), `${file}:${idx + 1}: multi-document YAML unsupported (fail-closed)`)
    assert.ok(!/^\s*<<\s*:/.test(raw), `${file}:${idx + 1}: YAML merge key (<<:) unsupported (fail-closed)`)
    assert.ok(!/(?:^|\s)[&*][A-Za-z_][A-Za-z0-9_-]*/.test(stripInlineComment(raw)), `${file}:${idx + 1}: YAML anchor/alias unsupported (fail-closed)`)

    out.push({ lineNo: idx + 1, indent, text: trimmed, raw })

    // Detect block scalar start (|, |-, |+, >, >-, >+) outside quoted strings
    const noComment = stripInlineComment(raw)
    if (/:\s*[|>][+-]?\d*$/.test(noComment)) {
      blockScalarIndent = indent
    }
  }
  return out
}

export function validateWorkflowYaml(file, text) {
  const lines = parseLogicalYamlLines(file, text)
  let inOn = false
  let onIndent = -1
  let inSchedule = false
  let scheduleIndent = -1
  let expectCronKey = false
  let jobsStartIdx = -1
  let cronsChecked = 0

  for (let i = 0; i < lines.length; i++) {
    const { lineNo, indent, text: t } = lines[i]

    if (indent === 0) {
      inOn = false
      inSchedule = false
      expectCronKey = false
      if (/^on\s*:/.test(t)) {
        const rest = stripInlineComment(t.replace(/^on\s*:/, ''))
        assert.ok(!/^[\[{]/.test(rest) || !/schedule/i.test(rest), `${file}:${lineNo}: flow-style on.schedule unsupported (fail-closed)`)
        inOn = true
        onIndent = indent
      } else if (/^jobs\s*:/.test(t)) {
        const rest = stripInlineComment(t.replace(/^jobs\s*:/, ''))
        assert.equal(rest, '', `${file}:${lineNo}: flow-style or inline jobs block unsupported (fail-closed)`)
        jobsStartIdx = i
      }
      continue
    }

    if (inOn && indent > onIndent) {
      if (inSchedule && indent <= scheduleIndent) {
        inSchedule = false
        expectCronKey = false
      }
      if (!inSchedule && /^schedule\s*:/.test(t)) {
        const rest = stripInlineComment(t.replace(/^schedule\s*:/, ''))
        assert.equal(rest, '', `${file}:${lineNo}: flow-style schedule syntax unsupported (fail-closed)`)
        inSchedule = true
        scheduleIndent = indent
        continue
      }
      if (inSchedule) {
        if (/^-\s*cron\s*:/.test(t)) {
          validateCronExpression(file, t.replace(/^-\s*cron\s*:/, ''))
          cronsChecked++
          expectCronKey = false
        } else if (t === '-') {
          expectCronKey = true
        } else if (expectCronKey && /^cron\s*:/.test(t)) {
          validateCronExpression(file, t.replace(/^cron\s*:/, ''))
          cronsChecked++
          expectCronKey = false
        } else {
          assert.fail(`${file}:${lineNo}: unsupported schedule entry "${t}" (fail-closed)`)
        }
      }
    }
  }

  assert.ok(jobsStartIdx >= 0, `${file}: missing top-level jobs section`)

  // Collect all lines belonging to top-level jobs:
  const jobLines = []
  for (let i = jobsStartIdx + 1; i < lines.length; i++) {
    if (lines[i].indent === 0) break
    jobLines.push(lines[i])
  }
  assert.ok(jobLines.length > 0, `${file}: jobs section has no jobs`)

  const jobIndent = jobLines[0].indent
  const jobs = []
  let current = null

  for (const item of jobLines) {
    if (item.indent < jobIndent) {
      assert.fail(`${file}:${item.lineNo}: malformed indentation inside jobs section (fail-closed)`)
    }
    if (item.indent === jobIndent) {
      const m = item.text.match(/^([A-Za-z0-9_-]+)\s*:(.*)$/)
      assert.ok(m, `${file}:${item.lineNo}: unsupported job declaration "${item.text}" (fail-closed)`)
      const inlineRest = stripInlineComment(m[2])
      assert.equal(inlineRest, '', `${file}:${item.lineNo}: inline/flow job body unsupported for job "${m[1]}" (fail-closed)`)
      current = { name: m[1], lineNo: item.lineNo, propIndent: null, props: [] }
      jobs.push(current)
    } else {
      assert.ok(current !== null, `${file}:${item.lineNo}: unexpected nested property before job header`)
      if (current.propIndent === null) current.propIndent = item.indent
      current.props.push(item)
    }
  }

  assert.ok(jobs.length > 0, `${file}: expected at least one job`)

  for (const job of jobs) {
    let runner = null
    let runnerCount = 0
    let timeout = null
    let timeoutCount = 0

    for (let j = 0; j < job.props.length; j++) {
      const prop = job.props[j]
      if (prop.indent !== job.propIndent) continue // Ignore step-level properties (e.g. step-only timeout-minutes)

      const m = prop.text.match(/^([A-Za-z0-9_-]+)\s*:(.*)$/)
      assert.ok(m, `${file}:${prop.lineNo}: unsupported job property "${prop.text}" in job "${job.name}" (fail-closed)`)
      const key = m[1]
      const rawVal = stripInlineComment(m[2])

      if (key === 'uses') {
        assert.fail(`${file}:${prop.lineNo}: job "${job.name}" calls reusable workflow "${rawVal}" which bypasses static runner/timeout verification (fail-closed)`)
      }
      if (key === 'strategy') {
        assert.fail(`${file}:${prop.lineNo}: job "${job.name}" uses matrix strategy which is unsupported by static zero-cost guard (fail-closed)`)
      }
      if (key === 'runs-on') {
        runnerCount++
        assert.equal(runnerCount, 1, `${file}:${prop.lineNo}: duplicate runs-on in job "${job.name}"`)
        assert.ok(rawVal.length > 0, `${file}:${prop.lineNo}: job "${job.name}" uses block-sequence/array runs-on labels (fail-closed)`)
        assert.ok(!/^[\[{]/.test(rawVal), `${file}:${prop.lineNo}: job "${job.name}" uses array/object runs-on "${rawVal}" (fail-closed)`)
        assert.ok(!rawVal.includes('${{'), `${file}:${prop.lineNo}: job "${job.name}" uses dynamic runs-on "${rawVal}" (fail-closed)`)
        runner = unquoteScalar(rawVal)
      } else if (key === 'timeout-minutes') {
        timeoutCount++
        assert.equal(timeoutCount, 1, `${file}:${prop.lineNo}: duplicate timeout-minutes in job "${job.name}"`)
        assert.match(rawVal, /^[0-9]+$/, `${file}:${prop.lineNo}: job "${job.name}" timeout-minutes "${rawVal}" must be a static integer (fail-closed)`)
        timeout = Number(rawVal)
      }
    }

    assert.ok(runner !== null, `${file}: job "${job.name}" missing runs-on`)
    assert.ok(
      ALLOWED_RUNNERS.has(runner),
      `${file}: job "${job.name}" uses disallowed or paid-risk runner "${runner}" (allowed: ${[...ALLOWED_RUNNERS].join(', ')})`
    )
    assert.ok(timeout !== null, `${file}: job "${job.name}" missing job-level timeout-minutes (step-only timeouts do not satisfy job guard)`)
    assert.ok(
      Number.isInteger(timeout) && timeout >= 1 && timeout <= MAX_TIMEOUT_MINUTES,
      `${file}: job "${job.name}" timeout-minutes=${timeout} must be between 1 and ${MAX_TIMEOUT_MINUTES}`
    )
  }

  return { jobs: jobs.length, crons: cronsChecked }
}

test('all repository GitHub Actions workflows pass per-job free-runner, job-timeout, and bounded-cron checks (#221)', () => {
  const files = fs.readdirSync(workflowsDir).filter(f => /\.ya?ml$/i.test(f)).sort()
  assert.ok(files.length > 0, 'Expected at least one workflow file')

  for (const file of files) {
    const text = fs.readFileSync(path.join(workflowsDir, file), 'utf8')
    const result = validateWorkflowYaml(file, text)
    assert.ok(result.jobs >= 1, `${file}: expected at least one validated job`)
  }

  // Confirm this billing-guard suite runs under the existing site CI workflow
  const testWf = fs.readFileSync(path.join(workflowsDir, 'test.yml'), 'utf8')
  assert.match(testWf, /node --test scripts\/\*\.test\.mjs/, 'test.yml must execute scripts/*.test.mjs including billing-guard.test.mjs')
})

test('negative fixtures: per-job billing guard rejects disallowed runners, array labels, missing/step-only timeouts, runaway/unquoted crons, and unsupported syntax (#221)', () => {
  // Positive control: valid multi-job workflow with unquoted safe cron
  const validMultiJob = `
name: Valid Multi-Job
on:
  schedule:
    - cron: 15 */6 * * *
jobs:
  lint:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - run: echo ok
  test:
    runs-on: ubuntu-24.04
    timeout-minutes: 10
    steps:
      - run: echo ok
`
  assert.deepEqual(validateWorkflowYaml('valid.yml', validMultiJob), { jobs: 2, crons: 1 })

  // 1. Disallowed paid-risk runner
  assert.throws(() => validateWorkflowYaml('bad-runner.yml', `
on: [push]
jobs:
  build:
    runs-on: macos-latest
    timeout-minutes: 5
    steps:
      - run: echo hi
`), /disallowed or paid-risk runner/)

  // 2. Inline array runner labels (fail closed even if ubuntu-latest appears inside)
  assert.throws(() => validateWorkflowYaml('array-runner-inline.yml', `
on: [push]
jobs:
  build:
    runs-on: [ubuntu-latest, self-hosted]
    timeout-minutes: 5
    steps:
      - run: echo hi
`), /array\/object runs-on/)

  // 3. Block-sequence array runner labels (fail closed)
  assert.throws(() => validateWorkflowYaml('array-runner-block.yml', `
on: [push]
jobs:
  build:
    runs-on:
      - ubuntu-latest
      - large-runner
    timeout-minutes: 5
    steps:
      - run: echo hi
`), /block-sequence\/array runs-on/)

  // 4. Step-only timeout does NOT satisfy job-level timeout requirement
  assert.throws(() => validateWorkflowYaml('step-only-timeout.yml', `
on: [push]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Step with timeout only
        timeout-minutes: 5
        run: echo hi
`), /missing job-level timeout-minutes/)

  // 5. Multi-job file where one job has timeout-minutes and a second job omits it
  assert.throws(() => validateWorkflowYaml('second-job-missing-timeout.yml', `
on: [push]
jobs:
  first:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - name: extra step timeout
        timeout-minutes: 3
        run: echo 1
  second:
    runs-on: ubuntu-latest
    steps:
      - run: echo 2
`), /job "second" missing job-level timeout-minutes/)

  // 6. Excessive timeout (> 15 minutes)
  assert.throws(() => validateWorkflowYaml('excessive-timeout.yml', `
on: [push]
jobs:
  build:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    steps:
      - run: echo hi
`), /must be between 1 and 15/)

  // 7. Excessive schedule frequency (quoted sub-hourly cron)
  assert.throws(() => validateWorkflowYaml('fast-cron-quoted.yml', `
on:
  schedule:
    - cron: '*/5 * * * *'
jobs:
  tick:
    runs-on: ubuntu-latest
    timeout-minutes: 2
    steps:
      - run: echo hi
`), /must pin minute field/)

  // 8. Excessive schedule frequency (UNQUOTED sub-hourly cron)
  assert.throws(() => validateWorkflowYaml('fast-cron-unquoted.yml', `
on:
  schedule:
    - cron: */5 * * * *
jobs:
  tick:
    runs-on: ubuntu-latest
    timeout-minutes: 2
    steps:
      - run: echo hi
`), /must pin minute field/)

  // 9. Excessive hourly schedule frequency (unquoted every-2h cron)
  assert.throws(() => validateWorkflowYaml('hourly-cron-unquoted.yml', `
on:
  schedule:
    - cron: 0 */2 * * *
jobs:
  tick:
    runs-on: ubuntu-latest
    timeout-minutes: 2
    steps:
      - run: echo hi
`), /exceeds free-tier schedule frequency/)

  // 10. Unsupported YAML syntax: anchors/aliases, reusable workflow uses:, matrix strategy (fail closed)
  assert.throws(() => validateWorkflowYaml('yaml-anchor.yml', `
on: [push]
jobs:
  base: &defaults
    runs-on: ubuntu-latest
    timeout-minutes: 5
`), /YAML anchor\/alias unsupported/)

  assert.throws(() => validateWorkflowYaml('reusable-workflow.yml', `
on: [push]
jobs:
  delegated:
    uses: org/repo/.github/workflows/paid.yml@main
`), /reusable workflow/)

  assert.throws(() => validateWorkflowYaml('matrix-runner.yml', `
on: [push]
jobs:
  build:
    strategy:
      matrix:
        os: [ubuntu-latest, macos-latest]
    runs-on: \${{ matrix.os }}
    timeout-minutes: 5
    steps:
      - run: echo hi
`), /matrix strategy/)
})

test('public repository files contain no live provider API keys or billing tokens', () => {
  const secretPattern = /(?:sk-or-v1-[a-f0-9]{48,}|gsk_[A-Za-z0-9]{40,}|tvly-(?:dev-|prod-)?[A-Za-z0-9]{24,}|AIzaSy[A-Za-z0-9_-]{33}|sk_live_[A-Za-z0-9]{20,}|rk_live_[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{60,})/
  const skipDirs = new Set(['.git', 'node_modules', 'images', 'downloads'])
  const textExts = new Set(['.js', '.mjs', '.cjs', '.ts', '.py', '.ps1', '.html', '.css', '.json', '.jsonc', '.yml', '.yaml', '.md', '.txt', '.xml', '.svg'])

  function scan(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skipDirs.has(entry.name)) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        scan(full)
      } else if (textExts.has(path.extname(entry.name).toLowerCase())) {
        if (full.endsWith('billing-guard.test.mjs')) continue
        const content = fs.readFileSync(full, 'utf8')
        assert.ok(!secretPattern.test(content), `Potential live API key/secret found in ${path.relative(root, full)}`)
      }
    }
  }
  scan(root)
})

test('zero-cost mandate documentation distinguishes static CI checks from live account billing verification (#221)', () => {
  const labMd = fs.readFileSync(path.join(root, 'LAB.md'), 'utf8')
  assert.match(labMd, /Workers Free/i)
  assert.match(labMd, /D1 Free/i)
  assert.match(labMd, /No automatic paid upgrades/i)

  const guide = fs.readFileSync(path.join(root, 'scripts', 'billing-guard.md'), 'utf8')
  assert.match(guide, /fail closed/i)
  assert.match(guide, /billing-protection\.test\.js/)
  assert.match(guide, /Static CI Checks vs\. Live Account Billing Verification/i)
})
