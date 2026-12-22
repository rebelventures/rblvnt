<#
.SYNOPSIS
Incremental private Lab Notes JSONL backup runner with automatic integrity verification.

.DESCRIPTION
Fetches new Lab Notes events after the last saved ID watermark (via POST /lab with $env:LAB_KEY, or
from an offline -SourceJsonPath fixture during tests), merges them safely without duplicate IDs into
an out-of-repo private JSONL file, validates unique IDs / parent links / isolated restore replay via
verify-lab-backup.ps1, and atomically updates the watermark state file. Never logs or stores LAB_KEY.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$BackupDir,
    [string]$FileName = 'lab-backup.jsonl',
    [string]$StateFile = 'lab-backup.state.json',
    [string]$Endpoint = 'https://agents.rblvnt.com/lab',
    [int]$BatchLimit = 50,
    [switch]$AllowInRepo,
    [string]$SourceJsonPath
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Test-InsideGitRepo {
    param([string]$PathToCheck)
    $current = [System.IO.Path]::GetFullPath($PathToCheck)
    while ($current) {
        if (Test-Path -LiteralPath (Join-Path $current '.git')) {
            return $true
        }
        $parent = Split-Path -Parent $current
        if (-not $parent -or $parent -eq $current) { break }
        $current = $parent
    }
    return $false
}

function Get-PropValue {
    param($Obj, [string]$Name)
    if ($null -eq $Obj) { return $null }
    $prop = $Obj.PSObject.Properties[$Name]
    if ($null -eq $prop) { return $null }
    return $prop.Value
}

if (-not $AllowInRepo.IsPresent -and (Test-InsideGitRepo -PathToCheck $BackupDir)) {
    throw "Refusing to write private Lab Notes backups inside a Git repository ($BackupDir). Choose an approved private encrypted directory outside the repo."
}

if (-not (Test-Path -LiteralPath $BackupDir)) {
    New-Item -ItemType Directory -Path $BackupDir -Force | Out-Null
}

$backupPath = Join-Path $BackupDir $FileName
$statePath = Join-Path $BackupDir $StateFile
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$verifierPath = Join-Path $scriptDir 'verify-lab-backup.ps1'

if (-not (Test-Path -LiteralPath $verifierPath -PathType Leaf)) {
    throw 'Required backup verifier missing. No files have been replaced.'
}
function Publish-VerifiedFile {
    param([string]$Staged, [string]$Destination)
    if ([System.IO.File]::Exists($Destination)) {
        [System.IO.File]::Replace($Staged, $Destination, "$Destination.previous")
    } else {
        [System.IO.File]::Move($Staged, $Destination)
    }
}

# The JSONL copy is authoritative. Never advance based on a stale state file.
$existingIds = New-Object 'System.Collections.Generic.HashSet[int]'
$afterId = 0

if (Test-Path -LiteralPath $backupPath) {
    $existingLines = [System.IO.File]::ReadAllLines($backupPath, [System.Text.Encoding]::UTF8)
    foreach ($line in $existingLines) {
        $trimmed = $line.Trim()
        if (-not $trimmed) { continue }
        $row = $trimmed | ConvertFrom-Json
        $rid = [int](Get-PropValue $row 'id')
        if ($rid -gt 0) {
            [void]$existingIds.Add($rid)
            if ($rid -gt $afterId) { $afterId = $rid }
        }
    }
}

if (Test-Path -LiteralPath $statePath) {
    $stateObj = [System.IO.File]::ReadAllText($statePath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
    if (-not [System.IO.File]::Exists($backupPath) -or
        [int]$stateObj.lastId -ne $afterId -or
        [int]$stateObj.totalEntries -ne $existingIds.Count -or
        [string]$stateObj.sha256 -ne (Get-FileHash -LiteralPath $backupPath -Algorithm SHA256).Hash) {
        throw 'Backup and state disagree. Preserve both copies and verify or rebuild in a separate private directory.'
    }
}

# Fetch new rows (> $afterId)
$fetched = New-Object System.Collections.Generic.List[object]

if ($SourceJsonPath) {
    if (-not (Test-Path -LiteralPath $SourceJsonPath)) {
        throw "Source fixture not found: $SourceJsonPath"
    }
    $rawFixture = [System.IO.File]::ReadAllText((Resolve-Path -LiteralPath $SourceJsonPath).Path, [System.Text.Encoding]::UTF8).Trim()
    $parsedFixture = $rawFixture | ConvertFrom-Json
    $items = if ($parsedFixture -is [System.Array]) { $parsedFixture } elseif ($null -ne (Get-PropValue $parsedFixture 'items')) { $parsedFixture.items } else { @($parsedFixture) }
    foreach ($row in @($items)) {
        $rid = [int](Get-PropValue $row 'id')
        if ($rid -gt $afterId) {
            $fetched.Add($row)
        }
    }
} else {
    if (-not $env:LAB_KEY) {
        throw 'LAB_KEY environment variable is required. Supply it via a secret manager; never pass credentials on the command line or store them in this script.'
    }
    $headers = @{
        Authorization  = "Bearer $($env:LAB_KEY)"
        'Content-Type' = 'application/json'
    }
    $before = $null
    $limitVal = [Math]::Min([Math]::Max($BatchLimit, 1), 50)
    do {
        $argsMap = @{ limit = $limitVal }
        if ($afterId -gt 0) { $argsMap['after'] = $afterId }
        if ($null -ne $before) { $argsMap['before'] = $before }
        $payload = (@{ op = 'search'; args = $argsMap } | ConvertTo-Json -Compress -Depth 4)
        $resp = Invoke-WebRequest -Method Post -Uri $Endpoint -Headers $headers -Body $payload -MaximumRedirection 0 -UseBasicParsing
        if ($resp.StatusCode -lt 200 -or $resp.StatusCode -ge 300) {
            throw "Incomplete backup: HTTP $($resp.StatusCode)"
        }
        $utf8Body = [System.Text.Encoding]::UTF8.GetString($resp.RawContentStream.ToArray())
        $page = $utf8Body | ConvertFrom-Json
        foreach ($row in @($page.items)) {
            $fetched.Add($row)
        }
        $before = Get-PropValue $page 'before'
    } while ($null -ne $before)
}

# Sort ascending by ID and filter duplicates before writing to staged copy
$newRows = @($fetched | Sort-Object { [int](Get-PropValue $_ 'id') } | Where-Object {
    $rid = [int](Get-PropValue $_ 'id')
    ($rid -gt 0) -and (-not $existingIds.Contains($rid))
})

$stagedPath = "$backupPath.tmp"
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)

if (Test-Path -LiteralPath $backupPath) {
    [System.IO.File]::Copy($backupPath, $stagedPath, $true)
} else {
    [System.IO.File]::WriteAllText($stagedPath, '', $utf8NoBom)
}

if ($newRows.Count -gt 0) {
    $appendLines = New-Object System.Collections.Generic.List[string]
    foreach ($row in $newRows) {
        $appendLines.Add(($row | ConvertTo-Json -Compress -Depth 8))
    }
    [System.IO.File]::AppendAllLines($stagedPath, $appendLines, $utf8NoBom)
}

# Verify staged backup before replacing live backup or advancing watermark
if ((Test-Path -LiteralPath $verifierPath) -and ((Get-Item -LiteralPath $stagedPath).Length -gt 0)) {
    & $verifierPath -BackupPath $stagedPath | Out-Null
    if ($LASTEXITCODE -ne 0) {
        Remove-Item -LiteralPath $stagedPath -Force -ErrorAction SilentlyContinue
        throw 'Staged backup failed integrity verification; existing backup and watermark were preserved.'
    }
}

Publish-VerifiedFile $stagedPath $backupPath

# Compute updated watermark & checksum
$finalMaxId = $afterId
foreach ($r in $newRows) {
    $rid = [int](Get-PropValue $r 'id')
    if ($rid -gt $finalMaxId) { $finalMaxId = $rid }
}
$totalCount = $existingIds.Count + $newRows.Count
$fileHash = (Get-FileHash -LiteralPath $backupPath -Algorithm SHA256).Hash

$newState = [pscustomobject]@{
    lastId       = $finalMaxId
    totalEntries = $totalCount
    addedEntries = $newRows.Count
    lastRunUtc   = (Get-Date).ToUniversalTime().ToString('o')
    sha256       = $fileHash
    backupFile   = $FileName
}
$stateTmp = "$statePath.tmp"
[System.IO.File]::WriteAllText($stateTmp, ($newState | ConvertTo-Json -Depth 4), $utf8NoBom)
Publish-VerifiedFile $stateTmp $statePath

Write-Output ("Lab Backup Complete | added={0} total={1} lastId={2} sha256={3}" -f $newRows.Count, $totalCount, $finalMaxId, $fileHash.Substring(0, 12))
exit 0
