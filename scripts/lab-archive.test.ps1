Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$archiveScript = Join-Path $scriptDir 'lab-archive.ps1'

$tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("rblvnt-archive-test-" + [guid]::NewGuid().ToString('N'))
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
    $srcPath = Join-Path $tmpDir 'private-copy.jsonl'
    $archiveDir = Join-Path $tmpDir 'rotated'

    # Synthetic private copy with:
    # - Thread #1 (closed in 2026-10 -> should rotate to archive-2026-10.jsonl, preserving preparedBy & parent)
    # - Entry #3 (info decision in 2026-11 -> should rotate to archive-2026-11.jsonl)
    # - Thread #4 (open from 2026-10 -> MUST remain in active.jsonl because still open)
    # - Thread #6 (closed in 2026-12 after cutoff -> MUST remain in active.jsonl)
    @(
        '{"id":1,"ts":"2026-10-10T10:00:00Z","actor":"migration","preparedBy":"Astra 6.3","kind":"priority","title":"Old closed task","note":"Original decision on free-tier D1 limits","state":"open","tags":"d1 storage"}',
        '{"id":2,"parent":1,"ts":"2026-10-12T12:00:00Z","actor":"astra-6-3","actorRole":"delegate","directed":"owner","kind":"status","state":"closed","note":"Completed and verified."}',
        '{"id":3,"ts":"2026-11-05T08:00:00Z","actor":"owner","actorRole":"owner","kind":"decision","title":"Keep OBS intact","note":"Never purge shared OBS during archive rotation.","state":"info","tags":"storage obs"}',
        '{"id":4,"ts":"2026-10-15T09:00:00Z","actor":"astra-6-3","kind":"roadmap","title":"Long-running open item","note":"Still open and active","state":"open","tags":"roadmap"}',
        '{"id":5,"parent":4,"ts":"2026-10-16T09:00:00Z","actor":"gemini-steve_4","actorRole":"writer","kind":"comment","note":"Progress update on open item"}',
        '{"id":6,"ts":"2026-12-18T14:00:00Z","actor":"owner","actorRole":"owner","kind":"priority","title":"Recent closed task","note":"Closed after cutoff","state":"open","tags":"recent"}',
        '{"id":7,"parent":6,"ts":"2026-12-19T14:00:00Z","actor":"astra-6-3","kind":"status","state":"closed","note":"Closed recently"}'
    ) | Set-Content -Path $srcPath -Encoding UTF8

    $srcHashBefore = (Get-FileHash -LiteralPath $srcPath -Algorithm SHA256).Hash

    Run-Test 'rotates terminal pre-cutoff threads cleanly while keeping open/recent threads active and source intact' {
        & $archiveScript -Mode Rotate -SourcePath $srcPath -ArchiveDir $archiveDir -BeforeUtc '2026-12-01T00:00:00Z' | Out-Null
        Assert-True ($LASTEXITCODE -eq 0) "Rotate exited with $LASTEXITCODE"

        $srcHashAfter = (Get-FileHash -LiteralPath $srcPath -Algorithm SHA256).Hash
        Assert-True ($srcHashBefore -eq $srcHashAfter) 'Source copy was modified during rotation'

        $manifest = Get-Content -Path (Join-Path $archiveDir 'manifest.json') -Raw | ConvertFrom-Json
        Assert-True ($manifest.totalEvents -eq 7) "Expected totalEvents=7, got $($manifest.totalEvents)"
        Assert-True ($manifest.activeEvents -eq 4) "Expected activeEvents=4 (IDs 4,5,6,7), got $($manifest.activeEvents)"
        Assert-True ($manifest.archivedEvents -eq 3) "Expected archivedEvents=3 (IDs 1,2,3), got $($manifest.archivedEvents)"
        Assert-True (Test-Path -LiteralPath (Join-Path $archiveDir 'archive-2026-10.jsonl')) 'Missing archive-2026-10.jsonl'
        Assert-True (Test-Path -LiteralPath (Join-Path $archiveDir 'archive-2026-11.jsonl')) 'Missing archive-2026-11.jsonl'

        $verOut = Join-Path $tmpDir 'verify.json'
        & $archiveScript -Mode Verify -ArchiveDir $archiveDir -SourcePath $srcPath -OutFile $verOut | Out-Null
        Assert-True ($LASTEXITCODE -eq 0) "Verify exited with $LASTEXITCODE"
        $ver = Get-Content -Path $verOut -Raw | ConvertFrom-Json
        Assert-True ($ver.passed -eq $true) 'Expected lossless parity verify to pass'
    }

    Run-Test 'searches older archived entries and reconstructs full threads with attribution and shard provenance' {
        $qOut = Join-Path $tmpDir 'search-q.json'
        & $archiveScript -Mode Search -ArchiveDir $archiveDir -Query 'OBS rotation' -OutFile $qOut | Out-Null
        Assert-True ($LASTEXITCODE -eq 0) "Search exited with $LASTEXITCODE"
        $res = Get-Content -Path $qOut -Raw | ConvertFrom-Json
        Assert-True ($res.totalMatches -eq 1) "Expected 1 match, got $($res.totalMatches)"
        Assert-True ($res.items[0].id -eq 3) 'Expected ID #3'
        Assert-True ($res.items[0].sourceShard -eq 'archive-2026-11.jsonl') "Unexpected shard: $($res.items[0].sourceShard)"

        $tOut = Join-Path $tmpDir 'search-thread.json'
        & $archiveScript -Mode Search -ArchiveDir $archiveDir -Thread 1 -OutFile $tOut | Out-Null
        Assert-True ($LASTEXITCODE -eq 0) "Thread search exited with $LASTEXITCODE"
        $tRes = Get-Content -Path $tOut -Raw | ConvertFrom-Json
        Assert-True ($tRes.totalMatches -eq 2) "Expected 2 entries in thread #1, got $($tRes.totalMatches)"
        $rootHit = @($tRes.items | Where-Object { $_.id -eq 1 })[0]
        $childHit = @($tRes.items | Where-Object { $_.id -eq 2 })[0]
        Assert-True ($rootHit.preparedBy -eq 'Astra 6.3') 'preparedBy attribution lost'
        Assert-True ($childHit.directed -eq 'owner') 'directed attribution lost'
        Assert-True ($childHit.parent -eq 1) 'parent link lost'
    }

    Run-Test 'detects tampered shard checksums and fails Verify with exit 1' {
        $tamperDir = Join-Path $tmpDir 'tampered'
        Copy-Item -LiteralPath $archiveDir -Destination $tamperDir -Recurse -Force
        Add-Content -Path (Join-Path $tamperDir 'archive-2026-11.jsonl') -Value '{"id":99,"ts":"2026-11-06T00:00:00Z","actor":"x","kind":"info","note":"injected"}' -Encoding UTF8

        $rep = Join-Path $tmpDir 'tamper-ver.json'
        & $archiveScript -Mode Verify -ArchiveDir $tamperDir -OutFile $rep | Out-Null
        Assert-True ($LASTEXITCODE -eq 1) "Expected exit 1 on tampered shard, got $LASTEXITCODE"
        $verObj = Get-Content -Path $rep -Raw | ConvertFrom-Json
        Assert-True ($verObj.errorCount -ge 1) 'Expected checksum/count error'
    }

    Run-Test 'refuses to write rotated private shards inside a Git repository directory' {
        $fakeRepo = Join-Path $tmpDir 'fake-repo'
        New-Item -ItemType Directory -Path (Join-Path $fakeRepo '.git') -Force | Out-Null
        $blocked = $false
        try {
            & $archiveScript -Mode Rotate -SourcePath $srcPath -ArchiveDir (Join-Path $fakeRepo 'archives') -BeforeUtc '2026-12-01T00:00:00Z' | Out-Null
        } catch {
            $blocked = $_.Exception.Message -match 'Refusing to write private archive shards inside a Git repository'
        }
        Assert-True $blocked 'Expected Git repo safety guard to block rotation'
    }
} finally {
    if (Test-Path -LiteralPath $tmpDir) {
        Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

Write-Output "Summary: $passedTests passed, $failedTests failed"
if ($failedTests -gt 0) { exit 1 }
exit 0
