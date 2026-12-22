Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$checker = Join-Path $scriptDir 'check-release-log.ps1'

$tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("rblvnt-relcheck-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null

$passedTests = 0
$failedTests = 0

function Assert-True {
    param([bool]$Condition, [string]$Message)
    if (-not $Condition) { throw "Assertion failed: $Message" }
}

function Run-Test {
    param([string]$Name, [scriptblock]$Body)
    try {
        & $Body
        Write-Output "[PASS] $Name"
        $script:passedTests++
    } catch {
        Write-Output "[FAIL] $Name :: $($_.Exception.Message)"
        $script:failedTests++
    }
}

try {
    Run-Test 'passes clean release matched by SHA with full metadata and prior claim' {
        $commitsFile = Join-Path $tmpDir 'c1.json'
        $journalFile = Join-Path $tmpDir 'j1.jsonl'
        $outFile = Join-Path $tmpDir 'r1.json'

        @(@{ sha = '1f10df9e593cf74119efa447b1e84e0061690515'; date = '2026-12-21T15:12:32Z'; author = 'rebelventures'; message = 'Merge pull request #19 from rebelventures/lab-account-consent' }) |
            ConvertTo-Json | Set-Content -Path $commitsFile -Encoding UTF8

        @(
            '{"id":101,"parent":59,"kind":"status","state":"claimed","actor":"astra-6-3","note":"Claiming task"}',
            '{"id":102,"parent":59,"kind":"status","state":"resolved","actor":"astra-6-3","note":"Verified 10 backend tests passed for consent flow.","why":"Keep account attribution accurate","ref":"1f10df9e PR 19"}'
        ) | Set-Content -Path $journalFile -Encoding UTF8

        & $checker -CommitsPath $commitsFile -JournalPath $journalFile -OutFile $outFile -Strict | Out-Null
        Assert-True ($LASTEXITCODE -eq 0) "Expected exit 0, got $LASTEXITCODE"
        $rep = Get-Content -Path $outFile -Raw | ConvertFrom-Json
        Assert-True ($rep.passed -eq $true) 'Expected passed=true'
        Assert-True ($rep.summary.missingCount -eq 0) 'Expected 0 missing'
        Assert-True ($rep.summary.warningCount -eq 0) 'Expected 0 warnings'
    }

    Run-Test 'matches plural PR references and PR ranges (e.g., PRs 11-13, PRs 18 and 19)' {
        $commitsFile = Join-Path $tmpDir 'c2.json'
        $journalFile = Join-Path $tmpDir 'j2.json'
        $outFile = Join-Path $tmpDir 'r2.json'

        @(
            @{ sha = '233e6f1000000000000000000000000000000000'; message = 'Merge pull request #18 from rebelventures/lab-account-metadata' },
            @{ sha = 'aaaaaaa000000000000000000000000000000000'; message = 'Merge pull request #12 from rebelventures/lab-schema-types' }
        ) | ConvertTo-Json | Set-Content -Path $commitsFile -Encoding UTF8

        @{ items = @(
            @{ id = 95; parent = 89; kind = 'status'; state = 'claimed'; actor = 'astra-6-3'; note = 'Claimed' },
            @{ id = 96; parent = 89; kind = 'status'; state = 'resolved'; actor = 'astra-6-3'; note = 'Shipped PRs 11-13. Six tests passed.'; ref = 'PRs 11-13' },
            @{ id = 102; parent = 59; kind = 'change'; actor = 'astra-6-3'; note = 'Account attribution update for PRs 18 and 19. Ten tests passed.'; why = 'Separate account and model'; ref = 'PRs 18 and 19' }
        ) } | ConvertTo-Json -Depth 4 | Set-Content -Path $journalFile -Encoding UTF8

        & $checker -CommitsPath $commitsFile -JournalPath $journalFile -OutFile $outFile -Strict | Out-Null
        Assert-True ($LASTEXITCODE -eq 0) "Expected exit 0, got $LASTEXITCODE"
        $rep = Get-Content -Path $outFile -Raw | ConvertFrom-Json
        Assert-True ($rep.summary.commitsChecked -eq 2) 'Expected 2 checked commits'
        Assert-True ($rep.summary.missingCount -eq 0) 'Expected 0 missing'
    }

    Run-Test 'fails with exit 1 when a release commit has no matching Lab Notes entry' {
        $commitsFile = Join-Path $tmpDir 'c3.json'
        $journalFile = Join-Path $tmpDir 'j3.jsonl'
        $outFile = Join-Path $tmpDir 'r3.json'

        @(
            @{ sha = 'a8bfdffebf02aa1483c64f722c981cd5ae2e5d53'; message = 'Merge pull request #16 from rebelventures/lab-native-consent' }
        ) | ConvertTo-Json | Set-Content -Path $commitsFile -Encoding UTF8

        @('{"id":100,"parent":59,"kind":"status","state":"open","actor":"astra-6-3","note":"OAuth release PR 14 and PR 15 verified."}') |
            Set-Content -Path $journalFile -Encoding UTF8

        & $checker -CommitsPath $commitsFile -JournalPath $journalFile -OutFile $outFile | Out-Null
        Assert-True ($LASTEXITCODE -eq 1) "Expected exit 1, got $LASTEXITCODE"
        $rep = Get-Content -Path $outFile -Raw | ConvertFrom-Json
        Assert-True ($rep.passed -eq $false) 'Expected passed=false'
        Assert-True ($rep.summary.missingCount -eq 1) 'Expected 1 missing commit'
        Assert-True ($rep.missing[0].pr -eq '16') 'Expected missing PR 16'
    }

    Run-Test 'ignores scheduled automated data-refresh commits without false positives' {
        $commitsFile = Join-Path $tmpDir 'c4.json'
        $journalFile = Join-Path $tmpDir 'j4.jsonl'
        $outFile = Join-Path $tmpDir 'r4.json'

        @(
            @{ sha = '4d320e83d6b82b5d460d7e4dbc83804a5ab25900'; message = 'Refresh storefront data' },
            @{ sha = 'd5ba0fe000000000000000000000000000000000'; message = 'Record Apocalypse Index evidence and history' },
            @{ sha = 'fe54adc000000000000000000000000000000000'; message = 'Refresh website risk monitor readings' }
        ) | ConvertTo-Json | Set-Content -Path $commitsFile -Encoding UTF8

        @('{"id":1,"kind":"info","actor":"owner","note":"Baseline"}') |
            Set-Content -Path $journalFile -Encoding UTF8

        & $checker -CommitsPath $commitsFile -JournalPath $journalFile -OutFile $outFile -Strict | Out-Null
        Assert-True ($LASTEXITCODE -eq 0) "Expected exit 0, got $LASTEXITCODE"
        $rep = Get-Content -Path $outFile -Raw | ConvertFrom-Json
        Assert-True ($rep.summary.commitsIgnored -eq 3) 'Expected 3 ignored commits'
        Assert-True ($rep.summary.commitsChecked -eq 0) 'Expected 0 checked commits'
    }

    Run-Test 'flags missing ref, verification, and prior claim as warnings (failing only under -Strict)' {
        $commitsFile = Join-Path $tmpDir 'c5.json'
        $journalFile = Join-Path $tmpDir 'j5.jsonl'
        $outDefault = Join-Path $tmpDir 'r5-default.json'
        $outStrict = Join-Path $tmpDir 'r5-strict.json'

        @(@{ sha = 'deadbee000000000000000000000000000000000'; message = 'Merge pull request #77 from rebelventures/feat-x' }) |
            ConvertTo-Json | Set-Content -Path $commitsFile -Encoding UTF8

        @('{"id":200,"parent":77,"kind":"status","state":"resolved","actor":"gemini-steve_4","note":"Shipped PR 77."}') |
            Set-Content -Path $journalFile -Encoding UTF8

        & $checker -CommitsPath $commitsFile -JournalPath $journalFile -OutFile $outDefault | Out-Null
        Assert-True ($LASTEXITCODE -eq 0) "Expected default exit 0, got $LASTEXITCODE"
        $repD = Get-Content -Path $outDefault -Raw | ConvertFrom-Json
        Assert-True ($repD.summary.warningCount -ge 3) "Expected >=3 warnings, got $($repD.summary.warningCount)"

        & $checker -CommitsPath $commitsFile -JournalPath $journalFile -OutFile $outStrict -Strict | Out-Null
        Assert-True ($LASTEXITCODE -eq 1) "Expected strict exit 1, got $LASTEXITCODE"
    }

    Run-Test 'redacts private journal note bodies from output reports' {
        $commitsFile = Join-Path $tmpDir 'c6.json'
        $journalFile = Join-Path $tmpDir 'j6.jsonl'
        $outFile = Join-Path $tmpDir 'r6.json'
        $secretText = 'PRIVATE_JOURNAL_SENTINEL_DO_NOT_LEAK_9911'

        @(@{ sha = 'abcdef1234567890000000000000000000000000'; message = 'Fix edge case' }) |
            ConvertTo-Json | Set-Content -Path $commitsFile -Encoding UTF8

        @("{`"id`":301,`"kind`":`"change`",`"actor`":`"gemini-steve_4`",`"note`":`"$secretText tests passed`",`"why`":`"Fix bug`",`"ref`":`"abcdef1`"}") |
            Set-Content -Path $journalFile -Encoding UTF8

        $stdout = (& $checker -CommitsPath $commitsFile -JournalPath $journalFile -OutFile $outFile) -join "`n"
        $rawReport = Get-Content -Path $outFile -Raw
        Assert-True ($stdout -notmatch $secretText) 'Private note text leaked to stdout'
        Assert-True ($rawReport -notmatch $secretText) 'Private note text leaked to report JSON'
    }

    Run-Test 'rejects malformed JSONL cleanly' {
        $commitsFile = Join-Path $tmpDir 'c7.json'
        $journalFile = Join-Path $tmpDir 'j7.jsonl'

        @(@{ sha = '1234567000000000000000000000000000000000'; message = 'Change' }) |
            ConvertTo-Json | Set-Content -Path $commitsFile -Encoding UTF8
        @('{"id":1}', '{broken json') | Set-Content -Path $journalFile -Encoding UTF8

        $threw = $false
        try {
            & $checker -CommitsPath $commitsFile -JournalPath $journalFile | Out-Null
        } catch {
            $threw = $_.Exception.Message -match 'Invalid JSONL at line 2'
        }
        Assert-True $threw 'Expected malformed JSONL error at line 2'
    }
} finally {
    if (Test-Path -LiteralPath $tmpDir) {
        Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

Write-Output "Summary: $passedTests passed, $failedTests failed"
if ($failedTests -gt 0) { exit 1 }
exit 0
