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

# Required local embedded-image production SVG assets (no Drive hotlinks or external refs)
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
    }
    Assert-Check "asset $rel exists and is a valid self-contained embedded SVG with zero external refs" ($exists -and $validSvg)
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
