<#
.SYNOPSIS
Lightweight release-log check verifying that release commits have matching private Lab Notes entries.

.DESCRIPTION
Compares a list of release commits (from a JSON file or local git range) against a private Lab Notes
JSONL export, JSON search dump, or live private /lab query (via $env:LAB_KEY). Flags unlogged release
commits and reports metadata quality warnings (actor, structured ref, rationale, verification evidence,
and prior task claim). Never prints raw private journal bodies or credentials.
#>
[CmdletBinding()]
param(
    [string]$CommitsPath,
    [switch]$UseGit,
    [string]$GitRange = 'HEAD~10..HEAD',
    [string]$JournalPath,
    [switch]$LiveLab,
    [int]$LiveLimit = 50,
    [string]$IgnoreMessageRegex = '^(Refresh (website risk monitor readings|storefront data|recovery thrust)|Record Apocalypse Index evidence and history)\b',
    [switch]$MergeCommitsOnly,
    [switch]$Strict,
    [string]$OutFile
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

function Read-LabEntries {
    param([string]$Path, [switch]$Live, [int]$Limit)

    if ($Live) {
        if (-not $env:LAB_KEY) {
            throw 'LAB_KEY environment variable is required when using -LiveLab. Supply it via a secret manager; never pass it on the command line.'
        }
        $uri = 'https://agents.rblvnt.com/lab'
        $headers = @{
            Authorization  = "Bearer $($env:LAB_KEY)"
            'Content-Type' = 'application/json'
        }
        $body = (@{ op = 'search'; args = @{ limit = [Math]::Min([Math]::Max($Limit, 1), 50) } } | ConvertTo-Json -Compress)
        $resp = Invoke-WebRequest -Method Post -Uri $uri -Headers $headers -Body $body -UseBasicParsing
        $utf8 = [System.Text.Encoding]::UTF8.GetString($resp.RawContentStream.ToArray())
        $parsed = $utf8 | ConvertFrom-Json
        return @($parsed.items)
    }

    if (-not $Path) {
        throw 'Provide -JournalPath (JSONL or JSON export) or use -LiveLab.'
    }
    if (-not (Test-Path -LiteralPath $Path)) {
        throw "Journal file not found: $Path"
    }

    $raw = [System.IO.File]::ReadAllText((Resolve-Path -LiteralPath $Path).Path, [System.Text.Encoding]::UTF8).Trim()
    if (-not $raw) { return @() }

    if ($raw.StartsWith('{') -or $raw.StartsWith('[')) {
        try {
            $parsed = $raw | ConvertFrom-Json
            if ($parsed -is [System.Array]) { return @($parsed) }
            $items = Get-PropValue $parsed 'items'
            if ($null -ne $items) { return @($items) }
            return @($parsed)
        } catch {
            # Fall through to JSONL line-by-line parsing
        }
    }

    $entries = New-Object System.Collections.Generic.List[object]
    $lineNum = 0
    foreach ($line in ($raw -split "`r?`n")) {
        $lineNum++
        $trimmed = $line.Trim()
        if (-not $trimmed) { continue }
        try {
            $entries.Add(($trimmed | ConvertFrom-Json))
        } catch {
            throw "Invalid JSONL at line $lineNum in $Path`: $($_.Exception.Message)"
        }
    }
    return $entries.ToArray()
}

function Read-Commits {
    param([string]$Path, [switch]$FromGit, [string]$Range)

    if ($FromGit) {
        $gitCmd = Get-Command git -ErrorAction SilentlyContinue
        if (-not $gitCmd) {
            throw 'git is not available on PATH; supply -CommitsPath instead.'
        }
        $format = '%H%x1f%aI%x1f%an%x1f%s'
        $lines = & git log $Range "--pretty=format:$format"
        if ($LASTEXITCODE -ne 0) {
            throw "git log failed for range '$Range' (exit $LASTEXITCODE)."
        }
        $list = New-Object System.Collections.Generic.List[object]
        foreach ($line in @($lines)) {
            if (-not $line) { continue }
            $parts = $line -split [char]0x1f
            $list.Add([pscustomobject]@{
                sha     = $parts[0]
                date    = if ($parts.Length -gt 1) { $parts[1] } else { '' }
                author  = if ($parts.Length -gt 2) { $parts[2] } else { '' }
                message = if ($parts.Length -gt 3) { $parts[3] } else { '' }
            })
        }
        return $list.ToArray()
    }

    if (-not $Path) {
        throw 'Provide -CommitsPath (JSON array) or use -UseGit.'
    }
    if (-not (Test-Path -LiteralPath $Path)) {
        throw "Commits file not found: $Path"
    }

    $raw = [System.IO.File]::ReadAllText((Resolve-Path -LiteralPath $Path).Path, [System.Text.Encoding]::UTF8).Trim()
    if (-not $raw) { return @() }
    $parsed = $raw | ConvertFrom-Json
    $arr = if ($parsed -is [System.Array]) { $parsed } else { @($parsed) }

    $list = New-Object System.Collections.Generic.List[object]
    foreach ($item in $arr) {
        $commitObj = Get-PropValue $item 'commit'
        $sha = [string](Get-PropValue $item 'sha')
        $msg = if ($null -ne $commitObj) { [string](Get-PropValue $commitObj 'message') } else { [string](Get-PropValue $item 'message') }
        $firstLine = ($msg -split "`r?`n")[0]
        $date = if ($null -ne $commitObj -and $null -ne (Get-PropValue $commitObj 'author')) {
            [string](Get-PropValue (Get-PropValue $commitObj 'author') 'date')
        } else {
            [string](Get-PropValue $item 'date')
        }
        $author = if ($null -ne $commitObj -and $null -ne (Get-PropValue $commitObj 'author')) {
            [string](Get-PropValue (Get-PropValue $commitObj 'author') 'name')
        } else {
            [string](Get-PropValue $item 'author')
        }
        if ($sha) {
            $list.Add([pscustomobject]@{
                sha     = $sha
                date    = $date
                author  = $author
                message = $firstLine
            })
        }
    }
    return $list.ToArray()
}

function Test-PrReferenced {
    param([string]$Text, [string]$PrNumber)
    if (-not $Text -or -not $PrNumber) { return $false }
    $escaped = [regex]::Escape($PrNumber)
    if ($Text -match "(?i)\bPR\s*#?$escaped\b") { return $true }
    if ($Text -match "(?i)/pull/$escaped\b") { return $true }
    # Match plural forms like "PRs 18 and 19", "PRs 11/12", "PRs 11-13"
    $pluralMatches = [regex]::Matches($Text, '(?i)\bPRs\s+([0-9,\s/&and\-–]+)')
    foreach ($m in $pluralMatches) {
        $segment = $m.Groups[1].Value
        if ($segment -match "(?<!\d)$escaped(?!\d)") { return $true }
        $rangeMatches = [regex]::Matches($segment, '(\d+)\s*[-–]\s*(\d+)')
        foreach ($rm in $rangeMatches) {
            $start = [int]$rm.Groups[1].Value
            $end = [int]$rm.Groups[2].Value
            $num = [int]$PrNumber
            if ($num -ge $start -and $num -le $end) { return $true }
        }
    }
    return $false
}

function Find-MatchingLabEntries {
    param($Commit, [object[]]$Entries)

    $sha = [string]$Commit.sha
    $sha7 = if ($sha.Length -ge 7) { $sha.Substring(0, 7) } else { $sha }
    $pr = $null
    if ($Commit.message -match '^Merge pull request #(\d+)\b' -or $Commit.message -match '\(#(\d+)\)\s*$') {
        $pr = $Matches[1]
    }

    $matched = New-Object System.Collections.Generic.List[object]
    foreach ($entry in $Entries) {
        $refText = [string](Get-PropValue $entry 'ref')
        $noteText = [string](Get-PropValue $entry 'note')
        $titleText = [string](Get-PropValue $entry 'title')
        $whyText = [string](Get-PropValue $entry 'why')
        $combined = "$refText`n$titleText`n$noteText`n$whyText"

        $matchReason = $null
        if ($sha7 -and $combined -match "(?i)\b$([regex]::Escape($sha7))[0-9a-f]*\b") {
            $matchReason = 'sha'
        } elseif ($pr -and (Test-PrReferenced -Text $combined -PrNumber $pr)) {
            $matchReason = 'pr'
        }

        if ($matchReason) {
            $matched.Add([pscustomobject]@{
                entry       = $entry
                matchReason = $matchReason
                prNumber    = $pr
            })
        }
    }
    return $matched.ToArray()
}

$commits = @(Read-Commits -Path $CommitsPath -FromGit:$UseGit -Range $GitRange)
$entries = @(Read-LabEntries -Path $JournalPath -Live:$LiveLab -Limit $LiveLimit)

# Index claimed root threads so we can check claim discipline on resolved/closed status entries
$claimedRoots = New-Object 'System.Collections.Generic.HashSet[int]'
foreach ($e in $entries) {
    $st = [string](Get-PropValue $e 'state')
    if ($st -eq 'claimed') {
        $parentVal = Get-PropValue $e 'parent'
        $idVal = Get-PropValue $e 'id'
        $rootId = if ($null -ne $parentVal) { [int]$parentVal } elseif ($null -ne $idVal) { [int]$idVal } else { 0 }
        if ($rootId -gt 0) { [void]$claimedRoots.Add($rootId) }
    }
}

$checked = 0
$ignored = 0
$missing = New-Object System.Collections.Generic.List[object]
$warnings = New-Object System.Collections.Generic.List[object]
$results = New-Object System.Collections.Generic.List[object]

foreach ($c in $commits) {
    if ($MergeCommitsOnly -and ($c.message -notmatch '^Merge pull request #\d+\b')) {
        $ignored++
        continue
    }
    if ($IgnoreMessageRegex -and ($c.message -match $IgnoreMessageRegex)) {
        $ignored++
        continue
    }

    $checked++
    $sha7 = if ($c.sha.Length -ge 7) { $c.sha.Substring(0, 7) } else { $c.sha }
    $prNum = if ($c.message -match '^Merge pull request #(\d+)\b' -or $c.message -match '\(#(\d+)\)\s*$') { $Matches[1] } else { $null }
    $matchedEntries = @(Find-MatchingLabEntries -Commit $c -Entries $entries)

    if ($matchedEntries.Count -eq 0) {
        $rec = [pscustomobject]@{
            sha     = $sha7
            pr      = $prNum
            date    = $c.date
            message = $c.message
            status  = 'MISSING'
        }
        $missing.Add($rec)
        $results.Add($rec)
        continue
    }

    $entryWarnings = New-Object System.Collections.Generic.List[string]
    $hasStructuredRef = $false
    $hasActor = $false
    $hasRationale = $false
    $hasVerification = $false
    $matchedIds = New-Object System.Collections.Generic.List[int]

    foreach ($m in $matchedEntries) {
        $e = $m.entry
        $eid = [int](Get-PropValue $e 'id')
        $matchedIds.Add($eid)

        if ([string](Get-PropValue $e 'actor')) { $hasActor = $true }
        if ([string](Get-PropValue $e 'ref')) { $hasStructuredRef = $true }

        $kind = [string](Get-PropValue $e 'kind')
        $why = [string](Get-PropValue $e 'why')
        $note = [string](Get-PropValue $e 'note')
        if ($why -or ($kind -eq 'status' -and $note.Length -ge 20)) { $hasRationale = $true }
        if ("$note $why" -match '(?i)\b(test|tests|tested|passed|pass|verif\w*|check|checks|audit|smoke)\b') {
            $hasVerification = $true
        }

        $state = [string](Get-PropValue $e 'state')
        if ($kind -eq 'status' -and ($state -eq 'resolved' -or $state -eq 'closed')) {
            $parentVal = Get-PropValue $e 'parent'
            if ($null -ne $parentVal -and -not $claimedRoots.Contains([int]$parentVal)) {
                $entryWarnings.Add("Entry #$eid ($state on #$parentVal) has no prior 'claimed' transition in inspected journal")
            }
        }
    }

    if (-not $hasActor) { $entryWarnings.Add('Matched entry missing actor identity') }
    if (-not $hasStructuredRef) { $entryWarnings.Add('Matched entry missing structured ref field (SHA/PR only in prose)') }
    if (-not $hasRationale) { $entryWarnings.Add('Matched entry missing rationale (why)') }
    if (-not $hasVerification) { $entryWarnings.Add('Matched entry missing verification evidence') }

    foreach ($w in $entryWarnings) {
        $warnings.Add([pscustomobject]@{
            sha      = $sha7
            pr       = $prNum
            entryIds = @($matchedIds)
            warning  = $w
        })
    }

    $results.Add([pscustomobject]@{
        sha         = $sha7
        pr          = $prNum
        date        = $c.date
        message     = $c.message
        status      = if ($entryWarnings.Count -gt 0) { 'WARN' } else { 'OK' }
        entryIds    = @($matchedIds)
        matchVia    = @($matchedEntries | ForEach-Object { $_.matchReason } | Select-Object -Unique)
        warnings    = @($entryWarnings)
    })
}

$passed = ($missing.Count -eq 0) -and ((-not $Strict.IsPresent) -or ($warnings.Count -eq 0))
$report = [pscustomobject]@{
    generatedAt = (Get-Date).ToUniversalTime().ToString('o')
    passed      = $passed
    strict      = $Strict.IsPresent
    summary     = [pscustomobject]@{
        commitsTotal   = $commits.Count
        commitsChecked = $checked
        commitsIgnored = $ignored
        journalEntries = $entries.Count
        missingCount   = $missing.Count
        warningCount   = $warnings.Count
    }
    missing     = $missing.ToArray()
    warnings    = $warnings.ToArray()
    results     = $results.ToArray()
}

if ($OutFile) {
    $parentDir = Split-Path -Parent $OutFile
    if ($parentDir -and -not (Test-Path -LiteralPath $parentDir)) {
        New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
    }
    $jsonOut = $report | ConvertTo-Json -Depth 6
    [System.IO.File]::WriteAllText($OutFile, $jsonOut, [System.Text.UTF8Encoding]::new($false))
}

Write-Output ("Release Log Check: {0} | checked={1} ignored={2} missing={3} warnings={4}" -f `
    $(if ($passed) { 'PASS' } else { 'FAIL' }), $checked, $ignored, $missing.Count, $warnings.Count)

foreach ($m in $missing) {
    $prLabel = if ($m.pr) { " (PR #$($m.pr))" } else { '' }
    Write-Output ("  [MISSING] {0}{1}: {2}" -f $m.sha, $prLabel, $m.message)
}
foreach ($w in $warnings) {
    Write-Output ("  [WARN]    {0} (entries {1}): {2}" -f $w.sha, ($w.entryIds -join ','), $w.warning)
}

if (-not $passed) { exit 1 }
exit 0
