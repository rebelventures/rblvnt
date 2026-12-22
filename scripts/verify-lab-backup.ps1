<#
.SYNOPSIS
Verifies a private Lab Notes JSONL backup and runs an isolated restore replay check.

.DESCRIPTION
Validates JSONL syntax, required fields, unique IDs, optional ID contiguity, and parent-link
integrity (no orphans or cycles). Replays events in ascending ID order to verify state restoration
in isolation, optionally writing restored artifacts to -RestoreOutDir. Never prints raw private
journal note bodies or credentials.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$BackupPath,
    [int]$ExpectedMaxId = 0,
    [switch]$RequireContiguousIds,
    [string]$RestoreOutDir,
    [string]$ReportFile
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Get-PropValue {
    param($Obj, [string]$Name)
    if ($null -eq $Obj) { return $null }
    $prop = $Obj.PSObject.Properties[$Name]
    if ($null -eq $prop) { return $null }
    return $prop.Value
}

if (-not (Test-Path -LiteralPath $BackupPath)) {
    throw "Backup file not found: $BackupPath"
}

$resolvedBackup = (Resolve-Path -LiteralPath $BackupPath).Path
$rawLines = [System.IO.File]::ReadAllLines($resolvedBackup, [System.Text.Encoding]::UTF8)

$events = New-Object System.Collections.Generic.List[object]
$seenIds = New-Object 'System.Collections.Generic.HashSet[int]'
$duplicateIds = New-Object System.Collections.Generic.List[int]
$parseErrors = New-Object System.Collections.Generic.List[string]
$schemaErrors = New-Object System.Collections.Generic.List[string]
$parentErrors = New-Object System.Collections.Generic.List[string]
$restoreMismatches = New-Object System.Collections.Generic.List[string]

$lineNo = 0
foreach ($line in $rawLines) {
    $lineNo++
    $trimmed = $line.Trim()
    if (-not $trimmed) { continue }

    $obj = $null
    try {
        $obj = $trimmed | ConvertFrom-Json
    } catch {
        $parseErrors.Add("Line $lineNo`: invalid JSON ($($_.Exception.Message))")
        continue
    }

    $idVal = Get-PropValue $obj 'id'
    $idInt = 0
    if ($null -eq $idVal -or -not [int]::TryParse([string]$idVal, [ref]$idInt) -or $idInt -le 0) {
        $schemaErrors.Add("Line $lineNo`: missing or invalid positive integer id")
        continue
    }

    if (-not $seenIds.Add($idInt)) {
        $duplicateIds.Add($idInt)
    }

    foreach ($reqField in @('ts', 'actor', 'kind')) {
        $v = [string](Get-PropValue $obj $reqField)
        if (-not $v) {
            $schemaErrors.Add("Entry #$idInt (line $lineNo): missing required field '$reqField'")
        }
    }

    $events.Add($obj)
}

$byId = @{}
foreach ($ev in $events) {
    $eid = [int](Get-PropValue $ev 'id')
    if (-not $byId.ContainsKey($eid)) {
        $byId[$eid] = $ev
    }
}

# Check parent links and cycle safety
foreach ($ev in $events) {
    $eid = [int](Get-PropValue $ev 'id')
    $parentVal = Get-PropValue $ev 'parent'
    if ($null -eq $parentVal -or ([string]$parentVal).Trim() -eq '') { continue }

    $pidInt = 0
    if (-not [int]::TryParse([string]$parentVal, [ref]$pidInt) -or $pidInt -le 0) {
        $parentErrors.Add("Entry #$eid`: invalid parent reference '$parentVal'")
        continue
    }
    if ($pidInt -eq $eid) {
        $parentErrors.Add("Entry #$eid`: self-referential parent link")
        continue
    }
    if (-not $byId.ContainsKey($pidInt)) {
        $parentErrors.Add("Entry #$eid`: orphan parent reference #$pidInt not present in backup")
        continue
    }

    # Walk parent chain to detect cycles
    $visited = New-Object 'System.Collections.Generic.HashSet[int]'
    [void]$visited.Add($eid)
    $curr = $pidInt
    $depth = 0
    while ($curr -gt 0 -and $depth -lt 64) {
        if (-not $visited.Add($curr)) {
            $parentErrors.Add("Entry #$eid`: parent cycle detected involving #$curr")
            break
        }
        if (-not $byId.ContainsKey($curr)) { break }
        $nextParent = Get-PropValue $byId[$curr] 'parent'
        if ($null -eq $nextParent -or ([string]$nextParent).Trim() -eq '') { break }
        $nextInt = 0
        if (-not [int]::TryParse([string]$nextParent, [ref]$nextInt)) { break }
        $curr = $nextInt
        $depth++
    }
}

# Check completeness & optional ID contiguity
$sortedEvents = @($events | Sort-Object { [int](Get-PropValue $_ 'id') })
$minId = if ($sortedEvents.Count -gt 0) { [int](Get-PropValue $sortedEvents[0] 'id') } else { 0 }
$maxId = if ($sortedEvents.Count -gt 0) { [int](Get-PropValue $sortedEvents[$sortedEvents.Count - 1] 'id') } else { 0 }

$missingIds = New-Object System.Collections.Generic.List[int]
if ($RequireContiguousIds.IsPresent -and $sortedEvents.Count -gt 0) {
    for ($i = $minId; $i -le $maxId; $i++) {
        if (-not $seenIds.Contains($i)) {
            $missingIds.Add($i)
        }
    }
}

if ($ExpectedMaxId -gt 0 -and $maxId -lt $ExpectedMaxId) {
    $schemaErrors.Add("Completeness check failed: max ID in backup ($maxId) is less than expected ($ExpectedMaxId)")
}
if ($sortedEvents.Count -eq 0) {
    $schemaErrors.Add('Backup contains zero valid events')
}

# Isolated restore replay: reconstruct root state from ordered event history
$roots = @{}
foreach ($ev in $sortedEvents) {
    $eid = [int](Get-PropValue $ev 'id')
    $parentVal = Get-PropValue $ev 'parent'
    $kind = [string](Get-PropValue $ev 'kind')
    $state = [string](Get-PropValue $ev 'state')
    $actor = [string](Get-PropValue $ev 'actor')
    $ts = [string](Get-PropValue $ev 'ts')

    if ($null -eq $parentVal -or ([string]$parentVal).Trim() -eq '') {
        $initialState = if ($state) { $state } else { 'info' }
        $roots[$eid] = [ordered]@{
            id                    = $eid
            kind                  = $kind
            actor                 = $actor
            ts                    = $ts
            replayedState         = $initialState
            replayedLatest        = $eid
            holder                = if ($initialState -eq 'claimed') { $actor } else { $null }
            closedBy              = $null
            closedAt              = $null
            snapshotCurrent       = [string](Get-PropValue $ev 'current')
            snapshotCurrentFromId = if ([string](Get-PropValue $ev 'current')) { $eid } else { 0 }
            eventCount            = 1
        }
    } else {
        $pidInt = 0
        if ([int]::TryParse([string]$parentVal, [ref]$pidInt) -and $roots.ContainsKey($pidInt)) {
            $root = $roots[$pidInt]
            $root.eventCount = $root.eventCount + 1
            $childCurrent = [string](Get-PropValue $ev 'current')
            if ($childCurrent) {
                $root.snapshotCurrent = $childCurrent
                $root.snapshotCurrentFromId = $eid
            }
            if ($kind -eq 'status' -and $state) {
                $root.replayedState = $state
                $root.replayedLatest = $eid
                if ($state -eq 'claimed') {
                    $root.holder = $actor
                } elseif ($state -eq 'closed') {
                    $root.holder = $null
                    $root.closedBy = $actor
                    $root.closedAt = $ts
                } else {
                    $root.holder = $null
                }
            }
        }
    }
}

foreach ($rootId in ($roots.Keys | Sort-Object)) {
    $r = $roots[$rootId]
    if ($r.snapshotCurrent -and ($r.snapshotCurrentFromId -ge $r.replayedLatest) -and ($r.snapshotCurrent -ne $r.replayedState)) {
        $restoreMismatches.Add("Root #$rootId`: replayed state '$($r.replayedState)' differs from exported current '$($r.snapshotCurrent)'")
    }
}

$restoredCount = 0
if ($RestoreOutDir) {
    if (-not (Test-Path -LiteralPath $RestoreOutDir)) {
        New-Item -ItemType Directory -Path $RestoreOutDir -Force | Out-Null
    }
    $restoredEventsPath = Join-Path $RestoreOutDir 'restored-events.jsonl'
    $restoredRootsPath = Join-Path $RestoreOutDir 'restored-roots.json'

    $outLines = New-Object System.Collections.Generic.List[string]
    foreach ($ev in $sortedEvents) {
        $outLines.Add(($ev | ConvertTo-Json -Compress -Depth 8))
    }
    [System.IO.File]::WriteAllLines($restoredEventsPath, $outLines, [System.Text.UTF8Encoding]::new($false))

    $rootList = @($roots.Keys | Sort-Object | ForEach-Object { [pscustomobject]$roots[$_] })
    [System.IO.File]::WriteAllText($restoredRootsPath, ($rootList | ConvertTo-Json -Depth 6), [System.Text.UTF8Encoding]::new($false))
    $restoredCount = $outLines.Count
}

$passed = ($parseErrors.Count -eq 0) -and ($schemaErrors.Count -eq 0) -and ($duplicateIds.Count -eq 0) -and
          ($parentErrors.Count -eq 0) -and ($missingIds.Count -eq 0) -and ($restoreMismatches.Count -eq 0)

$report = [pscustomobject]@{
    verifiedAt        = (Get-Date).ToUniversalTime().ToString('o')
    passed            = $passed
    backupPath        = $resolvedBackup
    summary           = [pscustomobject]@{
        totalEvents      = $sortedEvents.Count
        uniqueIds        = $seenIds.Count
        minId            = $minId
        maxId            = $maxId
        rootThreads      = $roots.Count
        restoredEvents   = $restoredCount
        parseErrors      = $parseErrors.Count
        schemaErrors     = $schemaErrors.Count
        duplicateIds     = $duplicateIds.Count
        parentErrors     = $parentErrors.Count
        missingIds       = $missingIds.Count
        restoreMismatches = $restoreMismatches.Count
    }
    parseErrors       = $parseErrors.ToArray()
    schemaErrors      = $schemaErrors.ToArray()
    duplicateIds      = $duplicateIds.ToArray()
    parentErrors      = $parentErrors.ToArray()
    missingIds        = $missingIds.ToArray()
    restoreMismatches = $restoreMismatches.ToArray()
}

if ($ReportFile) {
    $repDir = Split-Path -Parent $ReportFile
    if ($repDir -and -not (Test-Path -LiteralPath $repDir)) {
        New-Item -ItemType Directory -Path $repDir -Force | Out-Null
    }
    [System.IO.File]::WriteAllText($ReportFile, ($report | ConvertTo-Json -Depth 6), [System.Text.UTF8Encoding]::new($false))
}

Write-Output ("Lab Backup Verify: {0} | events={1} roots={2} range={3}..{4} dups={5} parentErrs={6} gaps={7} restoreErrs={8}" -f `
    $(if ($passed) { 'PASS' } else { 'FAIL' }), $sortedEvents.Count, $roots.Count, $minId, $maxId, `
    $duplicateIds.Count, $parentErrors.Count, $missingIds.Count, $restoreMismatches.Count)

if (-not $passed) { exit 1 }
exit 0
