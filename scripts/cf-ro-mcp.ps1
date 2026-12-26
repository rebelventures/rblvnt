<#
.SYNOPSIS
  Restricted local read-only Cloudflare MCP server (stdio JSON-RPC 2.0) for RBLVNT.
.DESCRIPTION
  Calls Cloudflare REST API v4 directly using a scoped Account API Token from
  $env:CF_RO_STEVE_TOKEN (injected at runtime by Antigravity's native secret store).
  Enforces an explicit read-only endpoint allowlist, excludes all zone/DNS/D1/write
  endpoints, hardcodes dry=true for telemetry queries, disables HTTP redirects, and
  redacts account IDs, emails, and sensitive headers from all outputs.
#>
param(
  [switch]$TestMode
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# Ensure TLS 1.2 on Windows PowerShell 5.1
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
  # Ignore if platform enforces TLS natively
}

$script:ServerName = 'rblvnt-cloudflare-ro'
$script:ServerVersion = '1.0.0'
$script:SupportedProtocols = @('2025-06-18', '2025-03-26', '2024-11-05')
$script:CfApiBase = 'https://api.cloudflare.com/client/v4'
$script:DefaultScriptName = 'rblvnt-agents'
$script:CachedAccountId = $null
$script:HttpTransport = $null

$script:SensitiveKeyPattern = '^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|oai-sites-id-token|token|access_token|refresh_token|secret|password|api_key|apikey|author_email|userid|user_id|email)$'
$script:SensitiveBindingFieldPattern = '^(text|json|secret|key_base64|key_jwk|certificate|private_key)$'

function Test-HasProperty {
  param($Obj, [string]$PropName)
  if ($null -eq $Obj) { return $false }
  return ($null -ne $Obj.PSObject.Properties[$PropName])
}

function Test-ValidScriptName {
  param([string]$Name)
  if ([string]::IsNullOrWhiteSpace($Name)) { return $false }
  return ($Name -cmatch '^[a-z0-9][a-z0-9-]{0,62}$')
}

function Test-ValidTimezone {
  param([string]$Tz)
  if ([string]::IsNullOrWhiteSpace($Tz)) { return $false }
  if ($Tz -match '\.\.') { return $false }
  return ($Tz -cmatch '^[A-Za-z0-9_/+.-]{1,64}$')
}

function Assert-AllowedCloudflareRequest {
  param(
    [Parameter(Mandatory = $true)][string]$Method,
    [Parameter(Mandatory = $true)][string]$Url,
    [string]$BodyJson = $null
  )

  $m = $Method.ToUpperInvariant()
  if ($m -ne 'GET' -and $m -ne 'POST') {
    throw "Allowlist violation: HTTP method '$m' is not permitted."
  }

  $uri = $null
  if (-not [Uri]::TryCreate($Url, [UriKind]::Absolute, [ref]$uri)) {
    throw 'Allowlist violation: invalid URL.'
  }

  if ($uri.Scheme -ne 'https' -or $uri.Host -cne 'api.cloudflare.com' -or -not $uri.IsDefaultPort) {
    throw 'Allowlist violation: only https://api.cloudflare.com is permitted.'
  }

  # Block path traversal and encoded separators on the raw path
  $rawPath = $uri.GetComponents([UriComponents]::Path, [UriFormat]::UriEscaped)
  if ($rawPath -match '(?i)(\.\.|%2e|%2f|%5c)') {
    throw 'Allowlist violation: path traversal or encoded path separators are forbidden.'
  }

  $path = $uri.AbsolutePath

  # Explicit defense-in-depth denylist for excluded domains/surfaces
  if ($path -match '(?i)^/client/v4/(zones|user|memberships)' -or
      $path -match '(?i)/(dns_records|d1|tokens|ssl|firewall|rulesets|r2|kv|queues)(/|$)') {
    throw "Allowlist violation: endpoint path '$path' is explicitly excluded."
  }

  if ($m -eq 'GET') {
    $allowedGetPatterns = @(
      '^/client/v4/accounts$',
      '^/client/v4/accounts/[0-9a-f]{32}/workers/scripts$',
      '^/client/v4/accounts/[0-9a-f]{32}/workers/scripts/[a-z0-9][a-z0-9-]{0,62}/deployments$',
      '^/client/v4/accounts/[0-9a-f]{32}/workers/scripts/[a-z0-9][a-z0-9-]{0,62}/versions$',
      '^/client/v4/accounts/[0-9a-f]{32}/workers/scripts/[a-z0-9][a-z0-9-]{0,62}/schedules$',
      '^/client/v4/accounts/[0-9a-f]{32}/workers/scripts/[a-z0-9][a-z0-9-]{0,62}/settings$',
      '^/client/v4/accounts/[0-9a-f]{32}/workers/observability/usage$',
      '^/client/v4/accounts/[0-9a-f]{32}/workers/observability/agents/traces$'
    )
    $matched = $false
    foreach ($pat in $allowedGetPatterns) {
      if ($path -cmatch $pat) {
        $matched = $true
        break
      }
    }
    if (-not $matched) {
      throw "Allowlist violation: GET path '$path' is not in the read-only allowlist."
    }
    return $true
  }

  # POST is ONLY allowed for non-persisting telemetry/query with dry=true
  if ($m -eq 'POST') {
    if ($path -cnotmatch '^/client/v4/accounts/[0-9a-f]{32}/workers/observability/telemetry/query$') {
      throw "Allowlist violation: POST path '$path' is not in the read-only allowlist."
    }
    if ([string]::IsNullOrWhiteSpace($BodyJson)) {
      throw 'Allowlist violation: telemetry/query requires a JSON body with dry=true.'
    }
    $parsed = $BodyJson | ConvertFrom-Json
    if (-not (Test-HasProperty -Obj $parsed -PropName 'dry') -or ($parsed.dry -ne $true)) {
      throw 'Allowlist violation: telemetry/query MUST set dry=true (non-persisting read-only mode).'
    }
    return $true
  }

  throw 'Allowlist violation: unhandled request.'
}

function Protect-CfString {
  param(
    [AllowEmptyString()][string]$Text,
    [string]$AccountId = $null,
    [string]$Token = $null
  )
  if ($null -eq $Text) { return $null }
  $s = $Text
  if (-not [string]::IsNullOrEmpty($Token)) {
    $s = $s.Replace($Token, '<REDACTED_TOKEN>')
  }
  if (-not [string]::IsNullOrEmpty($AccountId)) {
    $s = [Regex]::Replace($s, [Regex]::Escape($AccountId), '<REDACTED_ACCOUNT_ID>', [Text.RegularExpressions.RegexOptions]::IgnoreCase)
  }
  $s = [Regex]::Replace($s, '(?i)\bBearer\s+[A-Za-z0-9._~+/=-]+', 'Bearer <REDACTED>')
  $s = [Regex]::Replace($s, '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}', '<REDACTED_EMAIL>')
  return $s
}

function Protect-CfValue {
  param(
    $Value,
    [string]$AccountId = $null,
    [string]$Token = $null,
    [switch]$StripBindingPayloads,
    [int]$Depth = 0
  )

  if ($null -eq $Value) { return $null }
  if ($Depth -gt 16) { return '<TRUNCATED_DEPTH>' }

  if ($Value -is [string]) {
    return (Protect-CfString -Text $Value -AccountId $AccountId -Token $Token)
  }

  if ($Value -is [ValueType]) {
    return $Value
  }

  if ($Value -is [System.Collections.IDictionary]) {
    $out = [ordered]@{}
    foreach ($k in $Value.Keys) {
      $ks = [string]$k
      if ($ks -match $script:SensitiveKeyPattern) {
        $out[$ks] = '<REDACTED>'
      } elseif ($StripBindingPayloads -and ($ks -match $script:SensitiveBindingFieldPattern)) {
        $out[$ks] = '<REDACTED_BINDING_VALUE>'
      } else {
        $childStrip = $StripBindingPayloads.IsPresent -or ($ks -ieq 'bindings')
        $out[$ks] = Protect-CfValue -Value $Value[$k] -AccountId $AccountId -Token $Token -StripBindingPayloads:$childStrip -Depth ($Depth + 1)
      }
    }
    return $out
  }

  if ($Value -is [System.Collections.IEnumerable]) {
    $arr = New-Object System.Collections.ArrayList
    foreach ($item in $Value) {
      [void]$arr.Add((Protect-CfValue -Value $item -AccountId $AccountId -Token $Token -StripBindingPayloads:$StripBindingPayloads -Depth ($Depth + 1)))
    }
    return ,$arr.ToArray()
  }

  if ($Value -is [PSCustomObject]) {
    $out = [ordered]@{}
    foreach ($prop in $Value.PSObject.Properties) {
      $ks = [string]$prop.Name
      if ($ks -match $script:SensitiveKeyPattern) {
        $out[$ks] = '<REDACTED>'
      } elseif ($StripBindingPayloads -and ($ks -match $script:SensitiveBindingFieldPattern)) {
        $out[$ks] = '<REDACTED_BINDING_VALUE>'
      } else {
        $childStrip = $StripBindingPayloads.IsPresent -or ($ks -ieq 'bindings')
        $out[$ks] = Protect-CfValue -Value $prop.Value -AccountId $AccountId -Token $Token -StripBindingPayloads:$childStrip -Depth ($Depth + 1)
      }
    }
    return $out
  }

  return (Protect-CfString -Text ([string]$Value) -AccountId $AccountId -Token $Token)
}

function Get-CfToken {
  $tok = $env:CF_RO_STEVE_TOKEN
  if ([string]::IsNullOrWhiteSpace($tok)) {
    throw 'Missing CF_RO_STEVE_TOKEN environment variable. Configure it in Antigravity plugin secret settings (RBLVNT Cloudflare Read-Only).'
  }
  return $tok.Trim()
}

function Invoke-DefaultCfHttp {
  param(
    [string]$Method,
    [string]$Url,
    [string]$Token,
    [string]$BodyJson = $null
  )

  $req = [Net.HttpWebRequest]::Create($Url)
  $req.Method = $Method
  $req.AllowAutoRedirect = $false
  $req.Timeout = 20000
  $req.ReadWriteTimeout = 20000
  $req.Accept = 'application/json'
  $req.UserAgent = 'rblvnt-cloudflare-ro-mcp/1.0.0'
  $req.Headers.Add('Authorization', "Bearer $Token")

  if ($Method -eq 'POST' -and $null -ne $BodyJson) {
    $bytes = [Text.Encoding]::UTF8.GetBytes($BodyJson)
    $req.ContentType = 'application/json; charset=utf-8'
    $req.ContentLength = $bytes.Length
    $reqStream = $req.GetRequestStream()
    try {
      $reqStream.Write($bytes, 0, $bytes.Length)
    } finally {
      $reqStream.Dispose()
    }
  }

  $statusCode = 0
  $respText = ''
  try {
    $resp = [Net.HttpWebResponse]$req.GetResponse()
    try {
      $statusCode = [int]$resp.StatusCode
      $reader = New-Object IO.StreamReader($resp.GetResponseStream(), [Text.Encoding]::UTF8)
      try { $respText = $reader.ReadToEnd() } finally { $reader.Dispose() }
    } finally {
      $resp.Dispose()
    }
  } catch [Net.WebException] {
    if ($null -ne $_.Exception.Response) {
      $errResp = [Net.HttpWebResponse]$_.Exception.Response
      try {
        $statusCode = [int]$errResp.StatusCode
        $reader = New-Object IO.StreamReader($errResp.GetResponseStream(), [Text.Encoding]::UTF8)
        try { $respText = $reader.ReadToEnd() } finally { $reader.Dispose() }
      } finally {
        $errResp.Dispose()
      }
    } else {
      throw ('Cloudflare network error: ' + $_.Exception.Message)
    }
  }

  return [PSCustomObject]@{
    StatusCode = $statusCode
    Body       = $respText
  }
}

function Invoke-CloudflareApi {
  param(
    [Parameter(Mandatory = $true)][string]$Method,
    [Parameter(Mandatory = $true)][string]$Url,
    [string]$BodyJson = $null
  )

  Assert-AllowedCloudflareRequest -Method $Method -Url $Url -BodyJson $BodyJson | Out-Null
  $token = Get-CfToken

  if ($null -ne $script:HttpTransport) {
    $raw = & $script:HttpTransport $Method $Url $token $BodyJson
  } else {
    $raw = Invoke-DefaultCfHttp -Method $Method -Url $Url -Token $token -BodyJson $BodyJson
  }

  $parsed = $null
  if (-not [string]::IsNullOrWhiteSpace($raw.Body)) {
    try {
      $parsed = $raw.Body | ConvertFrom-Json
    } catch {
      $parsed = $null
    }
  }

  if ($raw.StatusCode -lt 200 -or $raw.StatusCode -ge 300) {
    $codes = New-Object System.Collections.ArrayList
    $msgs = New-Object System.Collections.ArrayList
    if ($raw.StatusCode -ge 300 -and $raw.StatusCode -lt 400) {
      [void]$msgs.Add("HTTP redirect ($($raw.StatusCode)) rejected: redirects are disabled for read-only Cloudflare diagnostics.")
    }
    if ($null -ne $parsed -and (Test-HasProperty -Obj $parsed -PropName 'errors') -and $null -ne $parsed.errors) {
      foreach ($e in $parsed.errors) {
        if (Test-HasProperty -Obj $e -PropName 'code') { [void]$codes.Add($e.code) }
        if (Test-HasProperty -Obj $e -PropName 'message') {
          [void]$msgs.Add((Protect-CfString -Text ([string]$e.message) -AccountId $script:CachedAccountId -Token $token))
        }
      }
    }
    return [ordered]@{
      ok             = $false
      status         = $raw.StatusCode
      error_codes    = @($codes.ToArray())
      error_messages = @($msgs.ToArray())
    }
  }

  if ($null -eq $parsed) {
    return [ordered]@{
      ok             = $false
      status         = $raw.StatusCode
      error_codes    = @()
      error_messages = @('Cloudflare API returned non-JSON response.')
    }
  }

  return [ordered]@{
    ok     = $true
    status = $raw.StatusCode
    data   = $parsed
  }
}

function Resolve-CfAccountId {
  if (-not [string]::IsNullOrEmpty($script:CachedAccountId)) {
    return $script:CachedAccountId
  }

  $res = Invoke-CloudflareApi -Method 'GET' -Url "$($script:CfApiBase)/accounts?per_page=5"
  if (-not $res.ok) {
    throw "Failed to resolve Cloudflare account (HTTP $($res.status))."
  }

  $accounts = @()
  if ($null -ne $res.data.result) {
    $accounts = @($res.data.result)
  }
  if ($accounts.Count -ne 1) {
    throw "Expected exactly 1 scoped Cloudflare account, got $($accounts.Count)."
  }

  $acctId = [string]$accounts[0].id
  if ($acctId -cnotmatch '^[0-9a-f]{32}$') {
    throw 'Resolved Cloudflare account ID failed format validation.'
  }

  $script:CachedAccountId = $acctId
  return $acctId
}

function Get-ToolDefinitions {
  $roAnnotations = [ordered]@{
    readOnlyHint    = $true
    destructiveHint = $false
    idempotentHint  = $true
    openWorldHint   = $false
  }

  $scriptNameProp = [ordered]@{
    type        = 'string'
    description = 'Cloudflare Worker script name (lowercase alphanumeric and hyphens). Defaults to rblvnt-agents.'
    default     = 'rblvnt-agents'
  }

  $tools = @(
    [ordered]@{
      name        = 'cf_list_workers'
      description = 'List Cloudflare Worker scripts in the scoped account (metadata only; no source code or secrets).'
      inputSchema = [ordered]@{
        type                 = 'object'
        properties           = [ordered]@{}
        additionalProperties = $false
      }
      annotations = $roAnnotations
    },
    [ordered]@{
      name        = 'cf_worker_deployments'
      description = 'Get active deployments and version traffic splits for a Cloudflare Worker script.'
      inputSchema = [ordered]@{
        type                 = 'object'
        properties           = [ordered]@{ script_name = $scriptNameProp }
        additionalProperties = $false
      }
      annotations = $roAnnotations
    },
    [ordered]@{
      name        = 'cf_worker_versions'
      description = 'List recent deployed/uploaded versions metadata for a Cloudflare Worker script.'
      inputSchema = [ordered]@{
        type                 = 'object'
        properties           = [ordered]@{
          script_name = $scriptNameProp
          per_page    = [ordered]@{
            type        = 'integer'
            description = 'Number of recent versions to return (1-10, default 5).'
            minimum     = 1
            maximum     = 10
            default     = 5
          }
        }
        additionalProperties = $false
      }
      annotations = $roAnnotations
    },
    [ordered]@{
      name        = 'cf_worker_schedules'
      description = 'Get Cron Trigger schedules configured on a Cloudflare Worker script.'
      inputSchema = [ordered]@{
        type                 = 'object'
        properties           = [ordered]@{ script_name = $scriptNameProp }
        additionalProperties = $false
      }
      annotations = $roAnnotations
    },
    [ordered]@{
      name        = 'cf_worker_settings'
      description = 'Get Worker script settings, observability flags, and binding names/types (all binding secret/plain_text values are redacted).'
      inputSchema = [ordered]@{
        type                 = 'object'
        properties           = [ordered]@{ script_name = $scriptNameProp }
        additionalProperties = $false
      }
      annotations = $roAnnotations
    },
    [ordered]@{
      name        = 'cf_observability_usage'
      description = 'Get Workers Observability daily event counts and sizes for a bounded lookback window.'
      inputSchema = [ordered]@{
        type                 = 'object'
        properties           = [ordered]@{
          hours = [ordered]@{
            type        = 'integer'
            description = 'Lookback window in hours (1-2160, default 24).'
            minimum     = 1
            maximum     = 2160
            default     = 24
          }
          tz    = [ordered]@{
            type        = 'string'
            description = 'Optional IANA timezone for daily bins (default UTC).'
            default     = 'UTC'
          }
        }
        additionalProperties = $false
      }
      annotations = $roAnnotations
    },
    [ordered]@{
      name        = 'cf_observability_traces'
      description = 'List recent Workers Observability Agent Traces (metadata summaries).'
      inputSchema = [ordered]@{
        type                 = 'object'
        properties           = [ordered]@{
          service = [ordered]@{
            type        = 'string'
            description = 'Optional Worker service name filter.'
          }
          limit   = [ordered]@{
            type        = 'integer'
            description = 'Maximum traces to return (1-50, default 10).'
            minimum     = 1
            maximum     = 50
            default     = 10
          }
        }
        additionalProperties = $false
      }
      annotations = $roAnnotations
    },
    [ordered]@{
      name        = 'cf_observability_query'
      description = 'Run a strictly read-only, non-persisting (dry=true) Workers Observability telemetry query scoped to a Worker service.'
      inputSchema = [ordered]@{
        type                 = 'object'
        properties           = [ordered]@{
          service     = $scriptNameProp
          hours       = [ordered]@{
            type        = 'integer'
            description = 'Lookback window in hours (1-168, default 24).'
            minimum     = 1
            maximum     = 168
            default     = 24
          }
          view        = [ordered]@{
            type        = 'string'
            description = 'Query view: events (default), calculations, traces, or invocations.'
            enum        = @('events', 'calculations', 'traces', 'invocations')
            default     = 'events'
          }
          limit       = [ordered]@{
            type        = 'integer'
            description = 'Maximum rows/events to return (1-50, default 20).'
            minimum     = 1
            maximum     = 50
            default     = 20
          }
          level       = [ordered]@{
            type        = 'string'
            description = 'Optional log level filter: error, warn, info, log, or debug.'
            enum        = @('error', 'warn', 'info', 'log', 'debug')
          }
          status_code = [ordered]@{
            type        = 'integer'
            description = 'Optional HTTP status code filter (100-599).'
            minimum     = 100
            maximum     = 599
          }
          needle      = [ordered]@{
            type        = 'string'
            description = 'Optional case-insensitive literal substring search (max 120 chars; non-regex).'
          }
        }
        additionalProperties = $false
      }
      annotations = $roAnnotations
    }
  )

  return ,$tools
}

function Get-OptionalArg {
  param($ArgsObj, [string]$Name, $Default = $null)
  if ($null -eq $ArgsObj) { return $Default }
  if ($ArgsObj -is [System.Collections.IDictionary]) {
    if ($ArgsObj.Contains($Name) -and $null -ne $ArgsObj[$Name]) { return $ArgsObj[$Name] }
    return $Default
  }
  if (Test-HasProperty -Obj $ArgsObj -PropName $Name) {
    $val = $ArgsObj.$Name
    if ($null -ne $val) { return $val }
  }
  return $Default
}

function Invoke-CfTool {
  param(
    [Parameter(Mandatory = $true)][string]$ToolName,
    $Arguments = $null
  )

  $token = Get-CfToken
  $accountId = Resolve-CfAccountId

  switch ($ToolName) {
    'cf_list_workers' {
      $res = Invoke-CloudflareApi -Method 'GET' -Url "$($script:CfApiBase)/accounts/$accountId/workers/scripts"
      if (-not $res.ok) { return $res }
      $items = New-Object System.Collections.ArrayList
      foreach ($w in @($res.data.result)) {
        if ($null -eq $w) { continue }
        [void]$items.Add([ordered]@{
          id                 = $w.id
          created_on         = $w.created_on
          modified_on        = $w.modified_on
          compatibility_date = if (Test-HasProperty -Obj $w -PropName 'compatibility_date') { $w.compatibility_date } else { $null }
          usage_model        = if (Test-HasProperty -Obj $w -PropName 'usage_model') { $w.usage_model } else { $null }
          logpush            = if (Test-HasProperty -Obj $w -PropName 'logpush') { $w.logpush } else { $null }
          observability      = if (Test-HasProperty -Obj $w -PropName 'observability') { $w.observability } else { $null }
        })
      }
      return (Protect-CfValue -Value ([ordered]@{
        ok      = $true
        count   = $items.Count
        workers = @($items.ToArray())
      }) -AccountId $accountId -Token $token)
    }

    'cf_worker_deployments' {
      $scriptName = [string](Get-OptionalArg -ArgsObj $Arguments -Name 'script_name' -Default $script:DefaultScriptName)
      if (-not (Test-ValidScriptName -Name $scriptName)) {
        throw "Invalid script_name '$scriptName'."
      }
      $res = Invoke-CloudflareApi -Method 'GET' -Url "$($script:CfApiBase)/accounts/$accountId/workers/scripts/$scriptName/deployments"
      if (-not $res.ok) { return $res }
      return (Protect-CfValue -Value ([ordered]@{
        ok          = $true
        script_name = $scriptName
        result      = $res.data.result
      }) -AccountId $accountId -Token $token)
    }

    'cf_worker_versions' {
      $scriptName = [string](Get-OptionalArg -ArgsObj $Arguments -Name 'script_name' -Default $script:DefaultScriptName)
      if (-not (Test-ValidScriptName -Name $scriptName)) {
        throw "Invalid script_name '$scriptName'."
      }
      $perPage = [int](Get-OptionalArg -ArgsObj $Arguments -Name 'per_page' -Default 5)
      if ($perPage -lt 1 -or $perPage -gt 10) {
        throw 'per_page must be an integer between 1 and 10.'
      }
      $res = Invoke-CloudflareApi -Method 'GET' -Url "$($script:CfApiBase)/accounts/$accountId/workers/scripts/$scriptName/versions?per_page=$perPage"
      if (-not $res.ok) { return $res }
      return (Protect-CfValue -Value ([ordered]@{
        ok          = $true
        script_name = $scriptName
        result      = $res.data.result
      }) -AccountId $accountId -Token $token)
    }

    'cf_worker_schedules' {
      $scriptName = [string](Get-OptionalArg -ArgsObj $Arguments -Name 'script_name' -Default $script:DefaultScriptName)
      if (-not (Test-ValidScriptName -Name $scriptName)) {
        throw "Invalid script_name '$scriptName'."
      }
      $res = Invoke-CloudflareApi -Method 'GET' -Url "$($script:CfApiBase)/accounts/$accountId/workers/scripts/$scriptName/schedules"
      if (-not $res.ok) { return $res }
      return (Protect-CfValue -Value ([ordered]@{
        ok          = $true
        script_name = $scriptName
        result      = $res.data.result
      }) -AccountId $accountId -Token $token)
    }

    'cf_worker_settings' {
      $scriptName = [string](Get-OptionalArg -ArgsObj $Arguments -Name 'script_name' -Default $script:DefaultScriptName)
      if (-not (Test-ValidScriptName -Name $scriptName)) {
        throw "Invalid script_name '$scriptName'."
      }
      $res = Invoke-CloudflareApi -Method 'GET' -Url "$($script:CfApiBase)/accounts/$accountId/workers/scripts/$scriptName/settings"
      if (-not $res.ok) { return $res }
      return (Protect-CfValue -Value ([ordered]@{
        ok          = $true
        script_name = $scriptName
        result      = $res.data.result
      }) -AccountId $accountId -Token $token -StripBindingPayloads)
    }

    'cf_observability_usage' {
      $hours = [int](Get-OptionalArg -ArgsObj $Arguments -Name 'hours' -Default 24)
      if ($hours -lt 1 -or $hours -gt 2160) {
        throw 'hours must be an integer between 1 and 2160.'
      }
      $tz = [string](Get-OptionalArg -ArgsObj $Arguments -Name 'tz' -Default 'UTC')
      if (-not (Test-ValidTimezone -Tz $tz)) {
        throw "Invalid tz '$tz'."
      }
      $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
      $fromMs = $nowMs - ([int64]$hours * 3600000L)
      $tzEsc = [Uri]::EscapeDataString($tz)
      $url = "$($script:CfApiBase)/accounts/$accountId/workers/observability/usage?from=$fromMs&to=$nowMs&tz=$tzEsc"
      $res = Invoke-CloudflareApi -Method 'GET' -Url $url
      if (-not $res.ok) { return $res }
      return (Protect-CfValue -Value ([ordered]@{
        ok        = $true
        timeframe = [ordered]@{ from = $fromMs; to = $nowMs; tz = $tz }
        result    = $res.data.result
      }) -AccountId $accountId -Token $token)
    }

    'cf_observability_traces' {
      $service = Get-OptionalArg -ArgsObj $Arguments -Name 'service' -Default $null
      if (-not [string]::IsNullOrEmpty([string]$service) -and -not (Test-ValidScriptName -Name ([string]$service))) {
        throw "Invalid service '$service'."
      }
      $limit = [int](Get-OptionalArg -ArgsObj $Arguments -Name 'limit' -Default 10)
      if ($limit -lt 1 -or $limit -gt 50) {
        throw 'limit must be an integer between 1 and 50.'
      }
      $qs = "limit=$limit"
      if (-not [string]::IsNullOrEmpty([string]$service)) {
        $qs = "service=$([Uri]::EscapeDataString([string]$service))&$qs"
      }
      $res = Invoke-CloudflareApi -Method 'GET' -Url "$($script:CfApiBase)/accounts/$accountId/workers/observability/agents/traces?$qs"
      if (-not $res.ok) { return $res }
      return (Protect-CfValue -Value ([ordered]@{
        ok     = $true
        result = $res.data.result
      }) -AccountId $accountId -Token $token)
    }

    'cf_observability_query' {
      $service = [string](Get-OptionalArg -ArgsObj $Arguments -Name 'service' -Default $script:DefaultScriptName)
      if (-not (Test-ValidScriptName -Name $service)) {
        throw "Invalid service '$service'."
      }
      $hours = [int](Get-OptionalArg -ArgsObj $Arguments -Name 'hours' -Default 24)
      if ($hours -lt 1 -or $hours -gt 168) {
        throw 'hours must be an integer between 1 and 168.'
      }
      $view = [string](Get-OptionalArg -ArgsObj $Arguments -Name 'view' -Default 'events')
      if ($view -cnotin @('events', 'calculations', 'traces', 'invocations')) {
        throw "Invalid view '$view'. Must be one of: events, calculations, traces, invocations."
      }
      $limit = [int](Get-OptionalArg -ArgsObj $Arguments -Name 'limit' -Default 20)
      if ($limit -lt 1 -or $limit -gt 50) {
        throw 'limit must be an integer between 1 and 50.'
      }
      $level = Get-OptionalArg -ArgsObj $Arguments -Name 'level' -Default $null
      if ($null -ne $level -and ([string]$level -cnotin @('error', 'warn', 'info', 'log', 'debug'))) {
        throw "Invalid level '$level'."
      }
      $statusCode = Get-OptionalArg -ArgsObj $Arguments -Name 'status_code' -Default $null
      if ($null -ne $statusCode) {
        $scInt = [int]$statusCode
        if ($scInt -lt 100 -or $scInt -gt 599) {
          throw 'status_code must be between 100 and 599.'
        }
      }
      $needle = Get-OptionalArg -ArgsObj $Arguments -Name 'needle' -Default $null
      if ($null -ne $needle) {
        $needleStr = [string]$needle
        if ($needleStr.Length -gt 120) {
          throw 'needle must be at most 120 characters.'
        }
      }

      $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
      $fromMs = $nowMs - ([int64]$hours * 3600000L)

      $filters = New-Object System.Collections.ArrayList
      [void]$filters.Add([ordered]@{
        key       = '$metadata.service'
        operation = 'eq'
        type      = 'string'
        value     = $service
      })
      if ($null -ne $level) {
        [void]$filters.Add([ordered]@{
          key       = '$metadata.level'
          operation = 'eq'
          type      = 'string'
          value     = [string]$level
        })
      }
      if ($null -ne $statusCode) {
        [void]$filters.Add([ordered]@{
          key       = '$metadata.statusCode'
          operation = 'eq'
          type      = 'number'
          value     = [int]$statusCode
        })
      }

      $paramsObj = [ordered]@{
        datasets          = @('cloudflare-workers')
        filterCombination = 'and'
        filters           = @($filters.ToArray())
      }

      if ($null -ne $needle -and -not [string]::IsNullOrEmpty([string]$needle)) {
        $paramsObj['needle'] = [ordered]@{
          value     = [string]$needle
          isRegex   = $false
          matchCase = $false
        }
      }

      if ($view -eq 'calculations') {
        $paramsObj['calculations'] = @(
          [ordered]@{ operator = 'count'; alias = 'events_count' }
        )
        $paramsObj['groupBys'] = @(
          [ordered]@{ type = 'string'; value = '$metadata.level' },
          [ordered]@{ type = 'number'; value = '$metadata.statusCode' }
        )
        $paramsObj['limit'] = $limit
      }

      $queryBody = [ordered]@{
        queryId      = "rblvnt-ro-$nowMs"
        dry          = $true
        view         = $view
        limit        = $limit
        ignoreSeries = ($view -eq 'calculations')
        timeframe    = [ordered]@{
          from = $fromMs
          to   = $nowMs
        }
        parameters   = $paramsObj
      }

      $bodyJson = $queryBody | ConvertTo-Json -Depth 15 -Compress
      $url = "$($script:CfApiBase)/accounts/$accountId/workers/observability/telemetry/query"
      $res = Invoke-CloudflareApi -Method 'POST' -Url $url -BodyJson $bodyJson
      if (-not $res.ok) { return $res }

      return (Protect-CfValue -Value ([ordered]@{
        ok        = $true
        dry       = $true
        service   = $service
        view      = $view
        timeframe = [ordered]@{ from = $fromMs; to = $nowMs }
        result    = $res.data.result
      }) -AccountId $accountId -Token $token)
    }

    default {
      throw "UNKNOWN_TOOL:$ToolName"
    }
  }
}

function New-JsonRpcResult {
  param($Id, $Result)
  return ([ordered]@{
    jsonrpc = '2.0'
    id      = $Id
    result  = $Result
  } | ConvertTo-Json -Depth 20 -Compress)
}

function New-JsonRpcError {
  param($Id, [int]$Code, [string]$Message)
  $safeMsg = Protect-CfString -Text $Message -AccountId $script:CachedAccountId -Token $env:CF_RO_STEVE_TOKEN
  return ([ordered]@{
    jsonrpc = '2.0'
    id      = $Id
    error   = [ordered]@{
      code    = $Code
      message = $safeMsg
    }
  } | ConvertTo-Json -Depth 10 -Compress)
}

function Handle-McpLine {
  param([string]$Line)

  if ([string]::IsNullOrWhiteSpace($Line)) {
    return $null
  }

  $req = $null
  try {
    $req = $Line | ConvertFrom-Json
  } catch {
    return (New-JsonRpcError -Id $null -Code -32700 -Message 'Parse error: invalid JSON.')
  }

  $hasId = (Test-HasProperty -Obj $req -PropName 'id')
  $id = if ($hasId) { $req.id } else { $null }
  $method = if (Test-HasProperty -Obj $req -PropName 'method') { [string]$req.method } else { '' }
  $params = if (Test-HasProperty -Obj $req -PropName 'params') { $req.params } else { $null }

  # Notifications have no id and MUST NOT receive a response
  if (-not $hasId) {
    return $null
  }

  switch ($method) {
    'initialize' {
      $clientProto = $null
      if ($null -ne $params -and (Test-HasProperty -Obj $params -PropName 'protocolVersion')) {
        $clientProto = [string]$params.protocolVersion
      }
      $negotiated = if ($script:SupportedProtocols -contains $clientProto) { $clientProto } else { '2024-11-05' }
      return (New-JsonRpcResult -Id $id -Result ([ordered]@{
        protocolVersion = $negotiated
        capabilities    = [ordered]@{
          tools = [ordered]@{ listChanged = $false }
        }
        serverInfo      = [ordered]@{
          name    = $script:ServerName
          version = $script:ServerVersion
        }
      }))
    }

    'ping' {
      return (New-JsonRpcResult -Id $id -Result ([ordered]@{}))
    }

    'tools/list' {
      $tools = Get-ToolDefinitions
      return (New-JsonRpcResult -Id $id -Result ([ordered]@{
        tools = @($tools)
      }))
    }

    'tools/call' {
      if ($null -eq $params -or -not (Test-HasProperty -Obj $params -PropName 'name')) {
        return (New-JsonRpcError -Id $id -Code -32602 -Message 'Invalid params: missing tool name.')
      }
      $toolName = [string]$params.name
      $toolArgs = if (Test-HasProperty -Obj $params -PropName 'arguments') { $params.arguments } else { $null }
      try {
        $toolOut = Invoke-CfTool -ToolName $toolName -Arguments $toolArgs
        $jsonText = $toolOut | ConvertTo-Json -Depth 20 -Compress
        $isError = ($toolOut -is [System.Collections.IDictionary] -and $toolOut.Contains('ok') -and ($toolOut['ok'] -eq $false))
        $contentArr = @(
          [ordered]@{
            type = 'text'
            text = $jsonText
          }
        )
        return (New-JsonRpcResult -Id $id -Result ([ordered]@{
          content = @($contentArr)
          isError = [bool]$isError
        }))
      } catch {
        $errMsg = $_.Exception.Message
        if ($errMsg -like 'UNKNOWN_TOOL:*') {
          return (New-JsonRpcError -Id $id -Code -32601 -Message "Unknown tool: $toolName")
        }
        $safeErr = Protect-CfString -Text $errMsg -AccountId $script:CachedAccountId -Token $env:CF_RO_STEVE_TOKEN
        $errPayload = ([ordered]@{ ok = $false; error = $safeErr } | ConvertTo-Json -Depth 6 -Compress)
        $contentArr = @(
          [ordered]@{
            type = 'text'
            text = $errPayload
          }
        )
        return (New-JsonRpcResult -Id $id -Result ([ordered]@{
          content = @($contentArr)
          isError = $true
        }))
      }
    }

    default {
      return (New-JsonRpcError -Id $id -Code -32601 -Message "Method not found: $method")
    }
  }
}

function Start-McpStdioLoop {
  try {
    [Console]::InputEncoding = New-Object Text.UTF8Encoding($false)
    [Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
  } catch {
    # Non-interactive/redirected streams on some Unix hosts disallow setting Console encodings
  }

  while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) {
      break
    }
    $reply = Handle-McpLine -Line $line
    if ($null -ne $reply) {
      [Console]::Out.WriteLine($reply)
      [Console]::Out.Flush()
    }
  }
}

if (-not $TestMode) {
  Start-McpStdioLoop
}
