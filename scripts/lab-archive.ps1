<#
.SYNOPSIS
Offline free-tier Lab Notes archive rotation, verification, and federated historical search tool.

.DESCRIPTION
Operates strictly on private local JSONL copies (never modifies live D1 or the source export).
Supports three modes:
  - Rotate : Partitions a private JSONL copy into active.jsonl and immutable archive-YYYY-MM.jsonl
             shards using thread-coherent rules (keeping open/claimed/resolved threads and recent
             threads active) while preserving exact IDs, attribution, and parent links.
  - Verify : Validates manifest SHA-256 checksums, global ID uniqueness, parent-link integrity,
             attribution fields, and optional lossless parity against -SourcePath.
  - Search : Runs federated historical queries across active.jsonl and all archive shards.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('Rotate', 'Verify', 'Search')]
    [string]$Mode,

    [string]$SourcePath,
    [string]$ArchiveDir,
    [string]$BeforeUtc,
    [switch]$AllowInRepo,

    # Search filters
    [string]$Query,
    [int]$Id = 0,
    [int]$Thread = 0,
    [string]$Kind,
    [string]$Actor,
    [string]$Tag,
    [string]$Since,
    [string]$Until,
    [int]$Limit = 25,
    [switch]$MetadataOnly,
    [string]$OutFile
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$utf8NoBom = [System.Text.UTF8Encoding]::new($false)

function Get-PropValue {
    param($Obj, [string]$Name)
    if ($null -eq $Obj) { return $null }
    $prop = $Obj.PSObject.Properties[$Name]
    if ($null -eq $prop) { return $null }
    return $prop.Value
}

function Test-InsideGitRepo {
    param([string]$PathToCheck)
    $current = [System.IO.Path]::GetFullPath($PathToCheck)
    while ($current) {
        if (Test-Path -LiteralPath (Join-Path $current '.git')) { return $true }
        $parent = Split-Path -Parent $current
        if (-not $parent -or $parent -eq $current) { break }
        $current = $parent
    }
    return $false
}

function Read-JsonlEvents {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) {
        throw "JSONL file not found: $Path"
    }
    $resolved = (Resolve-Path -LiteralPath $Path).Path
    $lines = [System.IO.File]::ReadAllLines($resolved, [System.Text.Encoding]::UTF8)
    $list = New-Object System.Collections.Generic.List[object]
    $lineNo = 0
    foreach ($line in $lines) {
        $lineNo++
        $trimmed = $line.Trim()
        if (-not $trimmed) { continue }
        try {
            $list.Add(($trimmed | ConvertFrom-Json))
        } catch {
            throw "Invalid JSONL at line $lineNo in $resolved`: $($_.Exception.Message)"
        }
    }
    return $list.ToArray()
}

function Get-RootId {
    param($EventObj, [hashtable]$ById)
    $curr = $EventObj
    $visited = New-Object 'System.Collections.Generic.HashSet[int]'
    $depth = 0
    while ($null -ne $curr -and $depth -lt 64) {
        $eid = [int](Get-PropValue $curr 'id')
        if (-not $visited.Add($eid)) { return $eid }
        $pVal = Get-PropValue $curr 'parent'
        if ($null -eq $pVal -or ([string]$pVal).Trim() -eq '') { return $eid }
        $pidInt = [int]$pVal
        if (-not $ById.ContainsKey($pidInt)) { return $pidInt }
        $curr = $ById[$pidInt]
        $depth++
    }
    return [int](Get-PropValue $EventObj 'id')
}

function Invoke-VerifyArchive {
    param([string]$Dir, [string]$OriginalSource)

    if (-not $Dir -or -not (Test-Path -LiteralPath $Dir)) {
        throw "Archive directory not found: $Dir"
    }
    $manifestPath = Join-Path $Dir 'manifest.json'
    if (-not (Test-Path -LiteralPath $manifestPath)) {
        throw "Manifest not found: $manifestPath"
    }
    $manifest = [System.IO.File]::ReadAllText($manifestPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json

    $errors = New-Object System.Collections.Generic.List[string]
    $allEvents = New-Object System.Collections.Generic.List[object]
    $seenIds = New-Object 'System.Collections.Generic.HashSet[int]'
    $byId = @{}

    $shardEntries = @($manifest.shards)
    foreach ($s in $shardEntries) {
        $sPath = Join-Path $Dir $s.file
        if (-not (Test-Path -LiteralPath $sPath)) {
            $errors.Add("Missing shard file listed in manifest: $($s.file)")
            continue
        }
        $actualHash = (Get-FileHash -LiteralPath $sPath -Algorithm SHA256).Hash
        if ($actualHash -ne $s.sha256) {
            $errors.Add("SHA-256 mismatch for $($s.file): expected $($s.sha256), got $actualHash")
        }
        $shardEvents = @(Read-JsonlEvents -Path $sPath)
        if ($shardEvents.Count -ne [int]$s.eventCount) {
            $errors.Add("Event count mismatch for $($s.file): manifest=$($s.eventCount), actual=$($shardEvents.Count)")
        }
        foreach ($ev in $shardEvents) {
            $eid = [int](Get-PropValue $ev 'id')
            if ($eid -le 0) {
                $errors.Add("Invalid event id in $($s.file)")
                continue
            }
            if (-not $seenIds.Add($eid)) {
                $errors.Add("Duplicate event ID #$eid across archive set (found in $($s.file))")
            } else {
                $byId[$eid] = $ev
            }
            foreach ($req in @('ts', 'actor', 'kind')) {
                if (-not [string](Get-PropValue $ev $req)) {
                    $errors.Add("Entry #$eid in $($s.file) missing required attribution field '$req'")
                }
            }
            $allEvents.Add($ev)
        }
    }

    foreach ($ev in $allEvents) {
        $eid = [int](Get-PropValue $ev 'id')
        $pVal = Get-PropValue $ev 'parent'
        if ($null -ne $pVal -and ([string]$pVal).Trim() -ne '') {
            $pidInt = [int]$pVal
            if ($pidInt -eq $eid -or -not $byId.ContainsKey($pidInt)) {
                $errors.Add("Entry #$eid has broken parent link #$pidInt")
            }
        }
    }

    if ($OriginalSource) {
        $srcEvents = @(Read-JsonlEvents -Path $OriginalSource)
        if ($srcEvents.Count -ne $allEvents.Count) {
            $errors.Add("Lossless parity failed: source has $($srcEvents.Count) events, archive set has $($allEvents.Count)")
        }
        foreach ($sev in $srcEvents) {
            $sid = [int](Get-PropValue $sev 'id')
            if (-not $byId.ContainsKey($sid)) {
                $errors.Add("Lossless parity failed: source ID #$sid missing from archive set")
                continue
            }
            $aev = $byId[$sid]
            foreach ($attr in @('actor', 'actorRole', 'preparedBy', 'directed', 'kind', 'ts', 'parent')) {
                $sv = [string](Get-PropValue $sev $attr)
                $av = [string](Get-PropValue $aev $attr)
                if ($sv -ne $av) {
                    $errors.Add("Attribution drift on ID #$sid field '$attr': source='$sv' archive='$av'")
                }
            }
        }
    }

    return [pscustomobject]@{
        verifiedAt  = (Get-Date).ToUniversalTime().ToString('o')
        passed      = ($errors.Count -eq 0)
        archiveDir  = (Resolve-Path -LiteralPath $Dir).Path
        totalShards = $shardEntries.Count
        totalEvents = $allEvents.Count
        uniqueIds   = $seenIds.Count
        errorCount  = $errors.Count
        errors      = $errors.ToArray()
    }
}

if ($Mode -eq 'Rotate') {
    if (-not $SourcePath) { throw '-SourcePath is required for Rotate mode.' }
    if (-not $ArchiveDir) { throw '-ArchiveDir is required for Rotate mode.' }
    if (-not $BeforeUtc) { throw '-BeforeUtc (ISO-8601 UTC cutoff, e.g. 2026-12-01T00:00:00Z) is required for Rotate mode.' }
    if (-not $AllowInRepo.IsPresent -and (Test-InsideGitRepo -PathToCheck $ArchiveDir)) {
        throw "Refusing to write private archive shards inside a Git repository ($ArchiveDir)."
    }

    $cutoff = [DateTimeOffset]::Parse($BeforeUtc, [System.Globalization.CultureInfo]::InvariantCulture).UtcDateTime
    $events = @(Read-JsonlEvents -Path $SourcePath | Sort-Object { [int](Get-PropValue $_ 'id') })

    $byId = @{}
    foreach ($ev in $events) {
        $eid = [int](Get-PropValue $ev 'id')
        if ($byId.ContainsKey($eid)) {
            throw "Source backup contains duplicate ID #$eid; fix backup integrity before rotation."
        }
        $byId[$eid] = $ev
    }

    # Group events by root thread so threads stay coherent
    $threads = @{}
    foreach ($ev in $events) {
        $rootId = Get-RootId -EventObj $ev -ById $byId
        if (-not $threads.ContainsKey($rootId)) {
            $threads[$rootId] = New-Object System.Collections.Generic.List[object]
        }
        $threads[$rootId].Add($ev)
    }

    $activeEvents = New-Object System.Collections.Generic.List[object]
    $archiveBuckets = @{}

    foreach ($rootId in ($threads.Keys | Sort-Object)) {
        $threadEvents = @($threads[$rootId] | Sort-Object { [int](Get-PropValue $_ 'id') })
        $rootEv = $threadEvents[0]

        # Replay current state and find latest activity timestamp for the thread
        $currentState = [string](Get-PropValue $rootEv 'state')
        if (-not $currentState) { $currentState = 'info' }
        $latestTs = [DateTimeOffset]::Parse([string](Get-PropValue $rootEv 'ts'), [System.Globalization.CultureInfo]::InvariantCulture).UtcDateTime

        foreach ($tev in $threadEvents) {
            $tTs = [DateTimeOffset]::Parse([string](Get-PropValue $tev 'ts'), [System.Globalization.CultureInfo]::InvariantCulture).UtcDateTime
            if ($tTs -gt $latestTs) { $latestTs = $tTs }
            $kindVal = [string](Get-PropValue $tev 'kind')
            $stVal = [string](Get-PropValue $tev 'state')
            if ($kindVal -eq 'status' -and $stVal) {
                $currentState = $stVal
            }
        }

        $isTerminal = ($currentState -eq 'closed') -or ($currentState -eq 'archived') -or ($currentState -eq 'info')
        $canArchive = $isTerminal -and ($latestTs -lt $cutoff)

        if ($canArchive) {
            $bucketKey = $latestTs.ToString('yyyy-MM')
            if (-not $archiveBuckets.ContainsKey($bucketKey)) {
                $archiveBuckets[$bucketKey] = New-Object System.Collections.Generic.List[object]
            }
            foreach ($tev in $threadEvents) {
                $archiveBuckets[$bucketKey].Add($tev)
            }
        } else {
            foreach ($tev in $threadEvents) {
                $activeEvents.Add($tev)
            }
        }
    }

    if (-not (Test-Path -LiteralPath $ArchiveDir)) {
        New-Item -ItemType Directory -Path $ArchiveDir -Force | Out-Null
    }

    $shardsManifest = New-Object System.Collections.Generic.List[object]

    # Write active.jsonl
    $activeSorted = @($activeEvents | Sort-Object { [int](Get-PropValue $_ 'id') })
    $activePath = Join-Path $ArchiveDir 'active.jsonl'
    $activeLines = New-Object System.Collections.Generic.List[string]
    foreach ($ev in $activeSorted) { $activeLines.Add(($ev | ConvertTo-Json -Compress -Depth 8)) }
    [System.IO.File]::WriteAllLines($activePath, $activeLines, $utf8NoBom)
    $activeHash = (Get-FileHash -LiteralPath $activePath -Algorithm SHA256).Hash
    $shardsManifest.Add([pscustomobject]@{
        file       = 'active.jsonl'
        role       = 'active'
        eventCount = $activeSorted.Count
        minId      = if ($activeSorted.Count -gt 0) { [int](Get-PropValue $activeSorted[0] 'id') } else { $null }
        maxId      = if ($activeSorted.Count -gt 0) { [int](Get-PropValue $activeSorted[$activeSorted.Count - 1] 'id') } else { $null }
        sha256     = $activeHash
    })

    # Write archive-YYYY-MM.jsonl shards
    foreach ($bucket in ($archiveBuckets.Keys | Sort-Object)) {
        $bSorted = @($archiveBuckets[$bucket] | Sort-Object { [int](Get-PropValue $_ 'id') })
        $fileName = "archive-$bucket.jsonl"
        $shardPath = Join-Path $ArchiveDir $fileName
        $shardLines = New-Object System.Collections.Generic.List[string]
        foreach ($ev in $bSorted) { $shardLines.Add(($ev | ConvertTo-Json -Compress -Depth 8)) }
        [System.IO.File]::WriteAllLines($shardPath, $shardLines, $utf8NoBom)
        $shardHash = (Get-FileHash -LiteralPath $shardPath -Algorithm SHA256).Hash
        $shardsManifest.Add([pscustomobject]@{
            file       = $fileName
            role       = 'archive'
            period     = $bucket
            eventCount = $bSorted.Count
            minId      = [int](Get-PropValue $bSorted[0] 'id')
            maxId      = [int](Get-PropValue $bSorted[$bSorted.Count - 1] 'id')
            sha256     = $shardHash
        })
    }

    $manifestObj = [pscustomobject]@{
        version      = 1
        rotatedAtUtc = (Get-Date).ToUniversalTime().ToString('o')
        cutoffUtc    = $cutoff.ToString('o')
        totalEvents  = $events.Count
        activeEvents = $activeSorted.Count
        archivedEvents = ($events.Count - $activeSorted.Count)
        shards       = $shardsManifest.ToArray()
    }
    $manifestPath = Join-Path $ArchiveDir 'manifest.json'
    [System.IO.File]::WriteAllText($manifestPath, ($manifestObj | ConvertTo-Json -Depth 6), $utf8NoBom)

    $ver = Invoke-VerifyArchive -Dir $ArchiveDir -OriginalSource $SourcePath
    if (-not $ver.passed) {
        throw ("Post-rotation verification failed: " + ($ver.errors -join '; '))
    }

    Write-Output ("Lab Archive Rotate: PASS | total={0} active={1} archived={2} shards={3}" -f `
        $events.Count, $activeSorted.Count, ($events.Count - $activeSorted.Count), $shardsManifest.Count)
    exit 0
}

if ($Mode -eq 'Verify') {
    $ver = Invoke-VerifyArchive -Dir $ArchiveDir -OriginalSource $SourcePath
    if ($OutFile) {
        [System.IO.File]::WriteAllText($OutFile, ($ver | ConvertTo-Json -Depth 6), $utf8NoBom)
    }
    Write-Output ("Lab Archive Verify: {0} | shards={1} events={2} uniqueIds={3} errors={4}" -f `
        $(if ($ver.passed) { 'PASS' } else { 'FAIL' }), $ver.totalShards, $ver.totalEvents, $ver.uniqueIds, $ver.errorCount)
    if (-not $ver.passed) { exit 1 }
    exit 0
}

if ($Mode -eq 'Search') {
    if (-not $ArchiveDir -or -not (Test-Path -LiteralPath $ArchiveDir)) {
        throw "Archive directory not found: $ArchiveDir"
    }
    $manifestPath = Join-Path $ArchiveDir 'manifest.json'
    if (-not (Test-Path -LiteralPath $manifestPath)) {
        throw "Manifest not found: $manifestPath"
    }
    $manifest = [System.IO.File]::ReadAllText($manifestPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json

    $words = @()
    if ($Query) {
        $words = @($Query.Trim() -split '\s+' | Where-Object { $_ })
    }
    $sinceDt = if ($Since) { [DateTimeOffset]::Parse($Since, [System.Globalization.CultureInfo]::InvariantCulture).UtcDateTime } else { $null }
    $untilDt = if ($Until) { [DateTimeOffset]::Parse($Until, [System.Globalization.CultureInfo]::InvariantCulture).UtcDateTime } else { $null }

    $hits = New-Object System.Collections.Generic.List[object]

    foreach ($s in @($manifest.shards)) {
        $sPath = Join-Path $ArchiveDir $s.file
        if (-not (Test-Path -LiteralPath $sPath)) { continue }
        $shardEvents = @(Read-JsonlEvents -Path $sPath)
        foreach ($ev in $shardEvents) {
            $eid = [int](Get-PropValue $ev 'id')
            $pVal = Get-PropValue $ev 'parent'
            $pidInt = if ($null -ne $pVal -and ([string]$pVal).Trim() -ne '') { [int]$pVal } else { 0 }

            if ($Id -gt 0 -and $eid -ne $Id) { continue }
            if ($Thread -gt 0 -and $eid -ne $Thread -and $pidInt -ne $Thread) { continue }
            if ($Kind -and ([string](Get-PropValue $ev 'kind') -ne $Kind)) { continue }
            if ($Actor -and ([string](Get-PropValue $ev 'actor') -ne $Actor)) { continue }
            if ($Tag) {
                $tagsVal = [string](Get-PropValue $ev 'tags')
                $tagTokens = @($tagsVal -split '\s+' | Where-Object { $_ })
                if ($tagTokens -notcontains $Tag) { continue }
            }
            if ($null -ne $sinceDt -or $null -ne $untilDt) {
                $evDt = [DateTimeOffset]::Parse([string](Get-PropValue $ev 'ts'), [System.Globalization.CultureInfo]::InvariantCulture).UtcDateTime
                if ($null -ne $sinceDt -and $evDt -lt $sinceDt) { continue }
                if ($null -ne $untilDt -and $evDt -ge $untilDt) { continue }
            }
            if ($words.Count -gt 0) {
                $hay = (@(
                    [string](Get-PropValue $ev 'title'),
                    [string](Get-PropValue $ev 'note'),
                    [string](Get-PropValue $ev 'why'),
                    [string](Get-PropValue $ev 'tags'),
                    [string](Get-PropValue $ev 'ref')
                ) -join ' ')
                $allMatched = $true
                foreach ($w in $words) {
                    if ($hay.IndexOf($w, [System.StringComparison]::OrdinalIgnoreCase) -lt 0) {
                        $allMatched = $false
                        break
                    }
                }
                if (-not $allMatched) { continue }
            }

            $hitRecord = [pscustomobject]@{
                id          = $eid
                parent      = if ($pidInt -gt 0) { $pidInt } else { $null }
                ts          = [string](Get-PropValue $ev 'ts')
                actor       = [string](Get-PropValue $ev 'actor')
                actorRole   = Get-PropValue $ev 'actorRole'
                preparedBy  = Get-PropValue $ev 'preparedBy'
                directed    = Get-PropValue $ev 'directed'
                kind        = [string](Get-PropValue $ev 'kind')
                state       = Get-PropValue $ev 'state'
                title       = [string](Get-PropValue $ev 'title')
                tags        = [string](Get-PropValue $ev 'tags')
                ref         = [string](Get-PropValue $ev 'ref')
                sourceShard = [string]$s.file
                note        = if ($MetadataOnly.IsPresent) { $null } else { [string](Get-PropValue $ev 'note') }
            }
            $hits.Add($hitRecord)
        }
    }

    $sortedHits = @($hits | Sort-Object { [int]$_.id } -Descending | Select-Object -First ([Math]::Max($Limit, 1)))
    $resultObj = [pscustomobject]@{
        totalMatches = $hits.Count
        returned     = $sortedHits.Count
        items        = $sortedHits
    }

    if ($OutFile) {
        [System.IO.File]::WriteAllText($OutFile, ($resultObj | ConvertTo-Json -Depth 6), $utf8NoBom)
    }

    Write-Output ("Lab Archive Search: matches={0} returned={1}" -f $hits.Count, $sortedHits.Count)
    foreach ($h in $sortedHits) {
        Write-Output ("  #{0} [{1}] ({2}) {3} :: {4}" -f $h.id, $h.sourceShard, $h.actor, $h.kind, $h.title)
    }
    exit 0
}
