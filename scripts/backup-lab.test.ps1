Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$backupScript = Join-Path $scriptDir 'backup-lab.ps1'
$verifyScript = Join-Path $scriptDir 'verify-lab-backup.ps1'

$tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("rblvnt-backup-test-" + [guid]::NewGuid().ToString('N'))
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
    Run-Test 'runs initial + incremental backup with watermark advance and zero duplicates' {
        $bDir = Join-Path $tmpDir 'inc-store'
        $fix1 = Join-Path $tmpDir 'fixture1.json'
        $fix2 = Join-Path $tmpDir 'fixture2.json'

        @{ items = @(
            @{ id = 2; parent = 1; ts = '2026-12-20T20:10:00Z'; actor = 'astra-6-3'; kind = 'status'; state = 'claimed'; note = 'Claiming task #1' },
            @{ id = 1; ts = '2026-12-20T20:00:00Z'; actor = 'owner'; kind = 'priority'; state = 'open'; current = 'claimed'; note = 'Initial item — UTF-8 check' }
        ) } | ConvertTo-Json -Depth 4 | Set-Content -Path $fix1 -Encoding UTF8

        & $backupScript -BackupDir $bDir -SourceJsonPath $fix1 | Out-Null
        Assert-True ($LASTEXITCODE -eq 0) "Initial backup exit $LASTEXITCODE"
        $st1 = Get-Content -Path (Join-Path $bDir 'lab-backup.state.json') -Raw | ConvertFrom-Json
        Assert-True ($st1.lastId -eq 2) "Expected lastId=2, got $($st1.lastId)"
        Assert-True ($st1.totalEntries -eq 2) "Expected totalEntries=2, got $($st1.totalEntries)"

        # Second run includes overlapping ID 2 and new ID 3
        @{ items = @(
            @{ id = 3; parent = 1; ts = '2026-12-20T20:20:00Z'; actor = 'astra-6-3'; kind = 'status'; state = 'resolved'; note = 'Finished and verified.' },
            @{ id = 2; parent = 1; ts = '2026-12-20T20:10:00Z'; actor = 'astra-6-3'; kind = 'status'; state = 'claimed'; note = 'Claiming task #1' }
        ) } | ConvertTo-Json -Depth 4 | Set-Content -Path $fix2 -Encoding UTF8

        & $backupScript -BackupDir $bDir -SourceJsonPath $fix2 | Out-Null
        Assert-True ($LASTEXITCODE -eq 0) "Incremental backup exit $LASTEXITCODE"
        $st2 = Get-Content -Path (Join-Path $bDir 'lab-backup.state.json') -Raw | ConvertFrom-Json
        Assert-True ($st2.lastId -eq 3) "Expected lastId=3, got $($st2.lastId)"
        Assert-True ($st2.totalEntries -eq 3) "Expected totalEntries=3, got $($st2.totalEntries)"
        Assert-True ($st2.addedEntries -eq 1) "Expected addedEntries=1, got $($st2.addedEntries)"
    }

    Run-Test 'retains the previous backup and stops if the state is ahead or data is missing' {
        $dir = Join-Path $tmpDir 'state-recovery'
        $fixture = Join-Path $tmpDir 'state.json'
        $file = Join-Path $dir 'lab-backup.jsonl'
        $state = Join-Path $dir 'lab-backup.state.json'
        '[{"id":1,"ts":"2026-12-20T00:00:00Z","actor":"fixture","kind":"info","note":"one"}]' | Set-Content $fixture
        & $backupScript -BackupDir $dir -SourceJsonPath $fixture | Out-Null
        $original = (Get-FileHash $file).Hash
        & $backupScript -BackupDir $dir -SourceJsonPath $fixture | Out-Null
        Assert-True ((Get-FileHash "$file.previous").Hash -eq $original) 'Previous copy was not retained'
        $meta = Get-Content $state -Raw | ConvertFrom-Json
        $meta.lastId = 3
        $meta | ConvertTo-Json | Set-Content $state
        foreach ($mode in @('ahead','missing')) {
            if ($mode -eq 'missing') { Remove-Item $file }
            $blocked = $false
            try { & $backupScript -BackupDir $dir -SourceJsonPath $fixture | Out-Null }
            catch { $blocked = $_.Exception.Message -like '*Backup and state disagree*' }
            Assert-True $blocked "Backup should stop on $mode"
            Assert-True ((Get-FileHash "$file.previous").Hash -eq $original) 'Previous copy changed'
        }
    }

    Run-Test 'refuses to write backups inside a Git repository directory' {
        $fakeRepo = Join-Path $tmpDir 'fake-repo'
        New-Item -ItemType Directory -Path (Join-Path $fakeRepo '.git') -Force | Out-Null
        $nested = Join-Path $fakeRepo 'private-out'
        $fix = Join-Path $tmpDir 'fix-repo.json'
        '[{"id":1,"ts":"2026-12-20T00:00:00Z","actor":"owner","kind":"info","note":"x"}]' | Set-Content -Path $fix -Encoding UTF8

        $blocked = $false
        try {
            & $backupScript -BackupDir $nested -SourceJsonPath $fix | Out-Null
        } catch {
            $blocked = $_.Exception.Message -match 'Refusing to write private Lab Notes backups inside a Git repository'
        }
        Assert-True $blocked 'Expected repo-directory safety guard to block backup'
    }

    Run-Test 'detects duplicate IDs cleanly' {
        $dupFile = Join-Path $tmpDir 'dup.jsonl'
        $repFile = Join-Path $tmpDir 'dup-rep.json'
        @(
            '{"id":1,"ts":"2026-12-20T00:00:00Z","actor":"owner","kind":"info","note":"a"}',
            '{"id":1,"ts":"2026-12-20T00:01:00Z","actor":"owner","kind":"info","note":"b"}'
        ) | Set-Content -Path $dupFile -Encoding UTF8

        & $verifyScript -BackupPath $dupFile -ReportFile $repFile | Out-Null
        Assert-True ($LASTEXITCODE -eq 1) "Expected exit 1, got $LASTEXITCODE"
        $rep = Get-Content -Path $repFile -Raw | ConvertFrom-Json
        Assert-True ($rep.summary.duplicateIds -eq 1) 'Expected 1 duplicate ID'
    }

    Run-Test 'detects orphan parent links and self-referential parent cycles' {
        $badParent = Join-Path $tmpDir 'bad-parent.jsonl'
        $repFile = Join-Path $tmpDir 'bad-parent-rep.json'
        @(
            '{"id":1,"ts":"2026-12-20T00:00:00Z","actor":"owner","kind":"priority","state":"open","note":"root"}',
            '{"id":2,"parent":999,"ts":"2026-12-20T00:01:00Z","actor":"gemini-steve_4","kind":"comment","note":"orphan"}',
            '{"id":3,"parent":3,"ts":"2026-12-20T00:02:00Z","actor":"gemini-steve_4","kind":"comment","note":"self"}'
        ) | Set-Content -Path $badParent -Encoding UTF8

        & $verifyScript -BackupPath $badParent -ReportFile $repFile | Out-Null
        Assert-True ($LASTEXITCODE -eq 1) "Expected exit 1, got $LASTEXITCODE"
        $rep = Get-Content -Path $repFile -Raw | ConvertFrom-Json
        Assert-True ($rep.summary.parentErrors -eq 2) "Expected 2 parent errors, got $($rep.summary.parentErrors)"
    }

    Run-Test 'detects ID contiguity gaps and corrupt JSONL lines' {
        $gapFile = Join-Path $tmpDir 'gap.jsonl'
        $repFile = Join-Path $tmpDir 'gap-rep.json'
        @(
            '{"id":1,"ts":"2026-12-20T00:00:00Z","actor":"owner","kind":"info","note":"a"}',
            '{corrupt line',
            '{"id":3,"ts":"2026-12-20T00:02:00Z","actor":"owner","kind":"info","note":"c"}'
        ) | Set-Content -Path $gapFile -Encoding UTF8

        & $verifyScript -BackupPath $gapFile -RequireContiguousIds -ReportFile $repFile | Out-Null
        Assert-True ($LASTEXITCODE -eq 1) "Expected exit 1, got $LASTEXITCODE"
        $rep = Get-Content -Path $repFile -Raw | ConvertFrom-Json
        Assert-True ($rep.summary.parseErrors -eq 1) 'Expected 1 parse error'
        Assert-True ($rep.summary.missingIds -eq 1) 'Expected 1 missing ID (ID 2)'
    }

    Run-Test 'performs isolated restore replay, verifies root state, and redacts private bodies from stdout' {
        $okFile = Join-Path $tmpDir 'restore-src.jsonl'
        $restoreDir = Join-Path $tmpDir 'isolated-restore'
        $repFile = Join-Path $tmpDir 'restore-rep.json'
        $sentinel = 'PRIVATE_BACKUP_BODY_SENTINEL_7731'

        @(
            "{`"id`":10,`"ts`":`"2026-12-20T10:00:00Z`",`"actor`":`"owner`",`"kind`":`"priority`",`"state`":`"open`",`"current`":`"closed`",`"note`":`"$sentinel root`"}",
            '{"id":11,"parent":10,"ts":"2026-12-20T10:05:00Z","actor":"gemini-steve_4","kind":"status","state":"claimed","note":"working"}',
            '{"id":12,"parent":10,"ts":"2026-12-20T10:15:00Z","actor":"gemini-steve_4","kind":"status","state":"resolved","note":"ready"}',
            '{"id":13,"parent":10,"ts":"2026-12-20T10:20:00Z","actor":"owner","kind":"status","state":"closed","note":"done"}'
        ) | Set-Content -Path $okFile -Encoding UTF8

        $stdout = (& $verifyScript -BackupPath $okFile -RequireContiguousIds -RestoreOutDir $restoreDir -ReportFile $repFile) -join "`n"
        Assert-True ($LASTEXITCODE -eq 0) "Expected exit 0, got $LASTEXITCODE"
        Assert-True ($stdout -notmatch $sentinel) 'Private note leaked to stdout'

        $rep = Get-Content -Path $repFile -Raw | ConvertFrom-Json
        Assert-True ($rep.passed -eq $true) 'Expected passed=true'
        Assert-True ($rep.summary.restoredEvents -eq 4) 'Expected 4 restored events'

        $roots = Get-Content -Path (Join-Path $restoreDir 'restored-roots.json') -Raw | ConvertFrom-Json
        $root10 = @($roots)[0]
        Assert-True ($root10.replayedState -eq 'closed') "Expected replayedState=closed, got $($root10.replayedState)"
        Assert-True ($root10.replayedLatest -eq 13) "Expected replayedLatest=13, got $($root10.replayedLatest)"
        Assert-True ($root10.closedBy -eq 'owner') "Expected closedBy=owner, got $($root10.closedBy)"
    }
} finally {
    if (Test-Path -LiteralPath $tmpDir) {
        Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

Write-Output "Summary: $passedTests passed, $failedTests failed"
if ($failedTests -gt 0) { exit 1 }
exit 0
