param(
    [string]$SiteDir = ""
)

$ErrorActionPreference = "Stop"

if ([string]::IsNullOrEmpty($SiteDir)) {
    $repoRoot = Split-Path -Parent $PSScriptRoot
    $SiteDir = Join-Path $repoRoot "hyperfunflation"
}

$passed = 0
$failed = 0

function Assert-Check {
    param([string]$Name, [bool]$Condition, [string]$Detail = "")
    if ($Condition) {
        $script:passed++
        Write-Output "PASS: $Name"
    } else {
        $script:failed++
        Write-Error "FAIL: $Name $Detail" -ErrorAction Continue
    }
}

$crcTable = New-Object int64[] 256
for ($n = 0; $n -lt 256; $n++) {
    [int64]$c = [int64]$n
    for ($k = 0; $k -lt 8; $k++) {
        if (($c -band 1L) -ne 0L) { $c = 3988292384L -bxor ([int64][Math]::Floor($c / 2.0)) } else { $c = [int64][Math]::Floor($c / 2.0) }
    }
    $crcTable[$n] = $c
}

function Get-Crc32 {
    param([byte[]]$Data, [int]$Offset, [int]$Length)
    [int64]$c = 4294967295L
    for ($i = 0; $i -lt $Length; $i++) {
        $idx = [int](($c -bxor [int64]$Data[$Offset + $i]) -band 255L)
        $c = $script:crcTable[$idx] -bxor ([int64][Math]::Floor($c / 256.0))
    }
    return ($c -bxor 4294967295L)
}

$verifiedEmbeddedSha256 = @{
    "assets/coming-soon.svg"             = "fd318a595a44ac6bccbaff613b2679abafb1eaaf593c0dda94a0b7e285d3350e"
    "assets/brick-wall.svg"              = "b8d495844d778bdcc1e8aa83dcf13129a9617417878265283ac04e8809919d1f"
    "assets/viper-island-slots.svg"      = "e69e516b2d6f77e2a7ee2b1beebdf8e9dac71a9ab1a4b04a6022160b60d9d941"
    "assets/luxury-waitlist-dark.svg"    = "6514ce4e87ad5be12f902c5a9eeed3c1578989ef64ad289b081bc6e2c3ba4339"
    "assets/glitch-revenge-blackjack.svg" = "759ae0ddfe675a909a89ceab331e59744d3d713572d966190c78d04d558d517b"
}

function Test-EmbeddedImageIntegrity {
    param([string]$RawSvg, [string]$ExpectedSha256 = "")
    $m = [regex]::Match($RawSvg, 'data:image/(jpeg|png);base64,([^"''\s]+)')
    if (-not $m.Success) { return @{ Ok = $false; Detail = "missing base64 payload" } }
    $fmt = $m.Groups[1].Value
    $b64 = $m.Groups[2].Value
    if (($b64.Length % 4) -ne 0) { return @{ Ok = $false; Detail = "base64 length mod 4 != 0" } }
    if ($b64 -notmatch '^[A-Za-z0-9+/]+={0,2}$') { return @{ Ok = $false; Detail = "invalid base64 characters" } }
    try {
        $bytes = [Convert]::FromBase64String($b64)
        if ([Convert]::ToBase64String($bytes) -ne $b64) { return @{ Ok = $false; Detail = "non-canonical base64 round-trip" } }
    } catch {
        return @{ Ok = $false; Detail = $_.Exception.Message }
    }

    if (-not [string]::IsNullOrEmpty($ExpectedSha256)) {
        $sha = [System.Security.Cryptography.SHA256]::Create()
        $actualSha = ([BitConverter]::ToString($sha.ComputeHash($bytes))).Replace("-", "").ToLowerInvariant()
        $sha.Dispose()
        if ($actualSha -ne $ExpectedSha256) { return @{ Ok = $false; Detail = "decoded SHA-256 mismatch ($actualSha)" } }
    }

    $w = 0; $h = 0
    if ($fmt -eq "png") {
        $sig = [byte[]]@(0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A)
        if ($bytes.Length -le 33) { return @{ Ok = $false; Detail = "truncated PNG" } }
        for ($i = 0; $i -lt 8; $i++) { if ($bytes[$i] -ne $sig[$i]) { return @{ Ok = $false; Detail = "bad PNG signature" } } }
        $off = 8; $sawIend = $false; $idatCount = 0
        while ($off -lt $bytes.Length) {
            if ($off + 12 -gt $bytes.Length) { return @{ Ok = $false; Detail = "truncated PNG chunk" } }
            $len = ([int]$bytes[$off] -shl 24) -bor ([int]$bytes[$off+1] -shl 16) -bor ([int]$bytes[$off+2] -shl 8) -bor [int]$bytes[$off+3]
            $type = [System.Text.Encoding]::ASCII.GetString($bytes, $off + 4, 4)
            if ($off + 12 + $len -gt $bytes.Length) { return @{ Ok = $false; Detail = "truncated PNG chunk $type" } }
            [int64]$expCrc = ([int64]$bytes[$off+8+$len] * 16777216L) + ([int64]$bytes[$off+9+$len] * 65536L) + ([int64]$bytes[$off+10+$len] * 256L) + [int64]$bytes[$off+11+$len]
            [int64]$actCrc = Get-Crc32 -Data $bytes -Offset ($off + 4) -Length (4 + $len)
            if ($actCrc -ne $expCrc) { return @{ Ok = $false; Detail = "CRC mismatch in chunk $type" } }
            if ($type -eq "IHDR") {
                $w = ([int]$bytes[$off+8] -shl 24) -bor ([int]$bytes[$off+9] -shl 16) -bor ([int]$bytes[$off+10] -shl 8) -bor [int]$bytes[$off+11]
                $h = ([int]$bytes[$off+12] -shl 24) -bor ([int]$bytes[$off+13] -shl 16) -bor ([int]$bytes[$off+14] -shl 8) -bor [int]$bytes[$off+15]
            } elseif ($type -eq "IDAT") {
                $idatCount++
            } elseif ($type -eq "IEND") {
                if ($len -ne 0 -or ($off + 12) -ne $bytes.Length) { return @{ Ok = $false; Detail = "invalid IEND chunk" } }
                $sawIend = $true
            }
            $off += 12 + $len
        }
        if (-not $sawIend -or $idatCount -eq 0 -or $w -le 0 -or $h -le 0) { return @{ Ok = $false; Detail = "incomplete PNG structure" } }
    } else {
        if ($bytes.Length -le 100 -or $bytes[0] -ne 0xFF -or $bytes[1] -ne 0xD8 -or $bytes[$bytes.Length-2] -ne 0xFF -or $bytes[$bytes.Length-1] -ne 0xD9) {
            return @{ Ok = $false; Detail = "missing JPEG SOI/EOI markers" }
        }
        $pos = 2; $sawSof = $false; $sawSos = $false; $reachedEoi = $false
        while ($pos -lt $bytes.Length) {
            if ($bytes[$pos] -ne 0xFF) { return @{ Ok = $false; Detail = "expected JPEG marker at $pos" } }
            while ($pos -lt $bytes.Length -and $bytes[$pos] -eq 0xFF) { $pos++ }
            if ($pos -ge $bytes.Length) { return @{ Ok = $false; Detail = "truncated JPEG marker" } }
            $mk = $bytes[$pos++]
            if ($mk -eq 0xD9) {
                $reachedEoi = ($pos -eq $bytes.Length)
                break
            }
            if ($mk -eq 0xD8 -or ($mk -ge 0xD0 -and $mk -le 0xD7) -or $mk -eq 0x01) { continue }
            if ($pos + 2 -gt $bytes.Length) { return @{ Ok = $false; Detail = "truncated JPEG segment length" } }
            $segLen = ([int]$bytes[$pos] -shl 8) -bor [int]$bytes[$pos+1]
            if ($segLen -lt 2 -or $pos + $segLen -gt $bytes.Length) { return @{ Ok = $false; Detail = "out-of-bounds JPEG segment" } }
            if (($mk -ge 0xC0 -and $mk -le 0xC3) -or ($mk -ge 0xC5 -and $mk -le 0xC7) -or ($mk -ge 0xC9 -and $mk -le 0xCB) -or ($mk -ge 0xCD -and $mk -le 0xCF)) {
                $h = ([int]$bytes[$pos+3] -shl 8) -bor [int]$bytes[$pos+4]
                $w = ([int]$bytes[$pos+5] -shl 8) -bor [int]$bytes[$pos+6]
                $sawSof = $true
            }
            $pos += $segLen
            if ($mk -eq 0xDA) {
                $sawSos = $true
                while ($pos -lt $bytes.Length) {
                    if ($bytes[$pos] -ne 0xFF) { $pos++; continue }
                    while ($pos -lt $bytes.Length -and $bytes[$pos] -eq 0xFF) { $pos++ }
                    if ($pos -ge $bytes.Length) { return @{ Ok = $false; Detail = "truncated JPEG scan" } }
                    $nxt = $bytes[$pos]
                    if ($nxt -eq 0x00 -or ($nxt -ge 0xD0 -and $nxt -le 0xD7)) { $pos++; continue }
                    if ($nxt -eq 0xD9) { $reachedEoi = (($pos + 1) -eq $bytes.Length); $pos++; break }
                    return @{ Ok = $false; Detail = ("corrupt JPEG scan marker 0xFF{0:X2}" -f $nxt) }
                }
                break
            }
        }
        if (-not ($sawSof -and $sawSos -and $reachedEoi -and $w -gt 0 -and $h -gt 0)) {
            return @{ Ok = $false; Detail = "incomplete JPEG structure" }
        }
    }

    $wMatch = [regex]::Match($RawSvg, '<svg\b[^>]*\bwidth="(\d+)"')
    $hMatch = [regex]::Match($RawSvg, '<svg\b[^>]*\bheight="(\d+)"')
    if (-not ($wMatch.Success -and $hMatch.Success)) { return @{ Ok = $false; Detail = "missing svg width/height" } }
    if ([int]$wMatch.Groups[1].Value -ne $w -or [int]$hMatch.Groups[1].Value -ne $h) {
        return @{ Ok = $false; Detail = "svg dimensions do not match decoded ${w}x${h}" }
    }
    return @{ Ok = $true; Detail = "${fmt} ${w}x${h}" }
}

$htmlPath    = Join-Path $SiteDir "index.html"
$cssPath     = Join-Path $SiteDir "styles.css"
$jsPath      = Join-Path $SiteDir "app.js"
$favPath     = Join-Path $SiteDir "favicon.svg"
$robotsPath  = Join-Path $SiteDir "robots.txt"
$sitemapPath = Join-Path $SiteDir "sitemap.xml"
$docPath     = Join-Path $SiteDir "README.md"

Assert-Check "index.html exists" (Test-Path $htmlPath)
Assert-Check "styles.css exists" (Test-Path $cssPath)
Assert-Check "app.js exists" (Test-Path $jsPath)
Assert-Check "favicon.svg exists" (Test-Path $favPath)
Assert-Check "robots.txt exists" (Test-Path $robotsPath)
Assert-Check "sitemap.xml exists" (Test-Path $sitemapPath)
Assert-Check "README.md exists" (Test-Path $docPath)

$html    = Get-Content -Raw -Encoding UTF8 $htmlPath
$css     = Get-Content -Raw -Encoding UTF8 $cssPath
$js      = Get-Content -Raw -Encoding UTF8 $jsPath
$robots  = Get-Content -Raw -Encoding UTF8 $robotsPath
$sitemap = Get-Content -Raw -Encoding UTF8 $sitemapPath
$readme  = Get-Content -Raw -Encoding UTF8 $docPath

$externalHttpRe        = '(?i)https?://(?!www\.w3\.org/(?:2000/svg|1999/xlink)(?:["''\s>]|$))'
$externalVectorRefRe   = '(?i)(?:xlink:href|href|src)\s*=\s*["''](?!#)'
$externalEmbeddedRefRe = '(?i)(?:xlink:href|href|src)\s*=\s*["''](?!#|data:image/)'
$externalCssUrlRe      = '(?i)url\(\s*["'']?(?!#)'
$scriptTagRe           = '(?i)<script\b'

# Pure-vector SVG assets (logo & favicon — zero raster data, scalable paths, zero external refs)
$pureVectorAssets = @(
    "assets/logo.svg",
    "favicon.svg"
)

foreach ($rel in $pureVectorAssets) {
    $full = Join-Path $SiteDir ($rel -replace "/", [System.IO.Path]::DirectorySeparatorChar)
    $exists = Test-Path $full
    $validVec = $false
    if ($exists) {
        $raw = (Get-Content -Raw -Encoding UTF8 $full).Trim()
        $validVec = (
            $raw.StartsWith("<svg ") -and
            $raw.EndsWith("</svg>") -and
            $raw.Contains("<path ") -and
            (-not $raw.Contains("data:image/")) -and
            ($raw -notmatch '(?i)<image\b') -and
            ($raw -notmatch $scriptTagRe) -and
            ($raw -notmatch $externalHttpRe) -and
            ($raw -notmatch $externalVectorRefRe) -and
            ($raw -notmatch $externalCssUrlRe)
        )
    }
    Assert-Check "asset $rel exists and is a pure scalable vector SVG with zero external refs" ($exists -and $validVec)
}

# Required local embedded-image production SVG assets (strict base64 + binary PNG/JPEG + SHA-256 validation)
$expectedAssets = @(
    "assets/coming-soon.svg",
    "assets/brick-wall.svg",
    "assets/viper-island-slots.svg",
    "assets/luxury-waitlist-dark.svg",
    "assets/glitch-revenge-blackjack.svg"
)

foreach ($rel in $expectedAssets) {
    $full = Join-Path $SiteDir ($rel -replace "/", [System.IO.Path]::DirectorySeparatorChar)
    $exists = Test-Path $full
    $validSvg = $false
    $imgCheck = @{ Ok = $false; Detail = "missing" }
    if ($exists) {
        $raw = (Get-Content -Raw -Encoding UTF8 $full).Trim()
        $validSvg = (
            $raw.StartsWith("<svg ") -and
            $raw.Contains("data:image/") -and
            $raw.EndsWith("</svg>") -and
            ($raw -notmatch $scriptTagRe) -and
            ($raw -notmatch $externalHttpRe) -and
            ($raw -notmatch $externalEmbeddedRefRe) -and
            ($raw -notmatch $externalCssUrlRe)
        )
        $imgCheck = Test-EmbeddedImageIntegrity -RawSvg $raw -ExpectedSha256 $verifiedEmbeddedSha256[$rel]
    }
    Assert-Check "asset $rel exists and passes strict base64/binary/SHA-256 integrity with zero external refs" ($exists -and $validSvg -and $imgCheck.Ok) $imgCheck.Detail
}

Assert-Check "zero Google Drive hotlinks in HTML/CSS/JS" (
    ($html -notmatch "drive\.google\.com") -and
    ($css -notmatch "drive\.google\.com") -and
    ($js -notmatch "drive\.google\.com")
)

Assert-Check "zero external third-party runtime asset URLs in HTML/CSS/JS" (
    ($html -notmatch '(?:src|href)="https?://(?!hyperfunflation\.com/)') -and
    ($css -notmatch "https?://") -and
    ($js -notmatch "https?://")
)

# Navigation & anchor integrity
Assert-Check "navigation contains Games, Wallpapers, About Us, Connect" (
    ($html -match ">Games<") -and
    ($html -match ">Wallpapers<") -and
    ($html -match ">About Us<") -and
    ($html -match ">Connect<")
)

$hrefMatches = [regex]::Matches($html, 'href="#([^"]+)"')
$missingTargets = @()
foreach ($m in $hrefMatches) {
    $id = $m.Groups[1].Value
    if ($html -notmatch ('id="' + [regex]::Escape($id) + '"')) {
        $missingTargets += $id
    }
}
Assert-Check "all internal hash links resolve to DOM IDs" ($missingTargets.Count -eq 0) ("Missing: " + ($missingTargets -join ", "))

# Game cards in exact reference order with TM marks
$idxViper  = $html.IndexOf("Viper Island Slots&trade;")
$idxLuxury = $html.IndexOf("Luxury Waitlist: Texas Hold&rsquo;em&trade;")
$idxGlitch = $html.IndexOf("Glitch&rsquo;s Revenge: Blackjack&trade;")
Assert-Check "three game cards appear in approved reference order with TM marks" (
    ($idxViper -gt 0) -and ($idxLuxury -gt $idxViper) -and ($idxGlitch -gt $idxLuxury)
)
Assert-Check "dialog titles in app.js include TM marks" (
    ($js.Contains("Viper Island Slots™")) -and
    ($js.Contains("Luxury Waitlist: Texas Hold’em™")) -and
    ($js.Contains("Glitch’s Revenge: Blackjack™"))
)
Assert-Check "category pills Slots, Poker, Blackjack rendered as HTML" (
    ($html -match 'class="game-card__tag">Slots<') -and
    ($html -match 'class="game-card__tag">Poker<') -and
    ($html -match 'class="game-card__tag">Blackjack<')
)

# No email signup in this version
Assert-Check "no email signup input or form in placeholder page" (
    ($html -notmatch '<form\b') -and ($html -notmatch 'type="email"')
)

# Footer matches reference
Assert-Check "footer matches reference copyright text" (
    $html -match '&copy;\s*2026 HYPERFUNFLATION&trade; STUDIO &bull; ALL RIGHTS RESERVED'
)

# SEO metadata, JSON-LD, robots.txt, and sitemap.xml for hyperfunflation.com
Assert-Check "SEO canonical, robots, Open Graph, and Twitter tags target hyperfunflation.com" (
    ($html -match '<link rel="canonical" href="https://hyperfunflation\.com/">') -and
    ($html -match '<meta name="robots" content="index, follow') -and
    ($html -match '<meta property="og:url" content="https://hyperfunflation\.com/">') -and
    ($html -match '<meta property="og:title" content="[^"]+">') -and
    ($html -match '<meta property="og:description" content="[^"]+">') -and
    ($html -match '<meta name="twitter:card" content="summary">') -and
    ($html -match '<meta name="twitter:title" content="[^"]+">')
)

$ldMatch = [regex]::Match($html, '<script type="application/ld\+json">([\s\S]*?)</script>')
$ldValid = $false
if ($ldMatch.Success) {
    try {
        $ldObj = $ldMatch.Groups[1].Value | ConvertFrom-Json
        $ldValid = ($ldObj.'@context' -eq "https://schema.org") -and ($ldObj.'@graph'.Count -eq 3)
    } catch {
        $ldValid = $false
    }
}
Assert-Check "JSON-LD structured data parses cleanly with Organization, WebSite, and ItemList" $ldValid

Assert-Check "robots.txt and sitemap.xml reference https://hyperfunflation.com/" (
    ($robots -match 'Sitemap:\s*https://hyperfunflation\.com/sitemap\.xml') -and
    ($sitemap -match '<loc>https://hyperfunflation\.com/</loc>')
)

# Accessibility & reduced motion
Assert-Check "semantic landmarks and meta description present" (
    ($html -match '<html lang="en">') -and
    ($html -match '<meta name="description" content="[^"]{20,}">') -and
    ($html -match 'class="skip-link"') -and
    ($html -match '<header\b') -and
    ($html -match '<main\b') -and
    ($html -match '<footer\b') -and
    ($html -match '<h1\b') -and
    ($html -match '<dialog\b[^>]*aria-labelledby=')
)

Assert-Check "CSS includes prefers-reduced-motion guard and responsive mobile breakpoint" (
    ($css -match 'prefers-reduced-motion') -and
    ($css -match '@media\s*\(max-width:\s*860px\)') -and
    ($css -match 'overflow-x:\s*clip')
)

# Secure domain verification & Pages binding order before Porkbun DNS traffic cutover
$idxVerify = $readme.IndexOf("Verify domain ownership in GitHub first")
$idxBind   = $readme.IndexOf("Create, deploy, and bind the dedicated GitHub Pages origin")
$idxDns    = $readme.IndexOf("Point live traffic in Porkbun DNS")
Assert-Check "README preserves root CNAME and orders verification -> Pages binding -> DNS cutover" (
    ($readme -match 'root `CNAME` \(`rblvnt\.com`\) intact') -and
    ($readme -match 'https://rblvnt\.com/hyperfunflation/') -and
    ($readme -match '_github-pages-challenge-') -and
    ($idxVerify -gt 0) -and ($idxBind -gt $idxVerify) -and ($idxDns -gt $idxBind)
)

Write-Output "Summary: $passed passed, $failed failed"
if ($failed -gt 0) {
    exit 1
}
