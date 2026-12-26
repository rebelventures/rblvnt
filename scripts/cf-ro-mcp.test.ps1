<#
.SYNOPSIS
  Automated unit and stdio protocol regression tests for cf-ro-mcp.ps1.
  Runs completely offline with a mock HTTP transport (zero network, zero real secrets).
#>
param(
  [string]$ServerPath = (Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) 'cf-ro-mcp.ps1')
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($ServerPath) -or -not (Test-Path -LiteralPath $ServerPath)) {
  throw "Server script not found at: $ServerPath"
}

# Load cf-ro-mcp.ps1 functions in TestMode without requiring ExecutionPolicy Bypass
$serverSource = [IO.File]::ReadAllText($ServerPath, [Text.Encoding]::UTF8)
. ([ScriptBlock]::Create($serverSource)) -TestMode

$script:Passed = 0
$script:Failed = 0

function Assert-True {
  param([bool]$Condition, [string]$Name)
  if ($Condition) {
    $script:Passed++
    Write-Output "PASS: $Name"
  } else {
    $script:Failed++
    Write-Output "FAIL: $Name"
  }
}

function Assert-Throws {
  param([scriptblock]$Block, [string]$ExpectedPattern, [string]$Name)
  $threw = $false
  $msg = ''
  try {
    & $Block | Out-Null
  } catch {
    $threw = $true
    $msg = $_.Exception.Message
  }
  $ok = $threw -and ([string]::IsNullOrEmpty($ExpectedPattern) -or ($msg -match $ExpectedPattern))
  Assert-True -Condition $ok -Name "$Name$(if (-not $ok) { " [threw=$threw msg=$msg]" })"
}

$fakeAcct = '0123456789abcdef0123456789abcdef'
$fakeTok  = 'TEST_ONLY_FAKE_CF_TOKEN_NOT_REAL_987654'
$prevTok  = $env:CF_RO_STEVE_TOKEN
$env:CF_RO_STEVE_TOKEN = $fakeTok
$script:CachedAccountId = $null

$script:RecordedRequests = New-Object System.Collections.ArrayList

$script:HttpTransport = {
  param($Method, $Url, $Token, $BodyJson)
  [void]$script:RecordedRequests.Add([PSCustomObject]@{
    Method = $Method
    Url    = $Url
    Body   = $BodyJson
  })

  if ($Url -match '/client/v4/accounts\?per_page=5$') {
    return [PSCustomObject]@{
      StatusCode = 200
      Body = (@{
        success = $true
        result  = @(@{ id = $fakeAcct; name = 'owner@example.com''s Account' })
      } | ConvertTo-Json -Depth 10 -Compress)
    }
  }

  if ($Url -match "/accounts/$fakeAcct/workers/scripts$") {
    return [PSCustomObject]@{
      StatusCode = 200
      Body = (@{
        success = $true
        result  = @(@{
          id                 = 'rblvnt-agents'
          created_on         = '2026-01-01T00:00:00Z'
          modified_on        = '2026-12-22T00:00:00Z'
          compatibility_date = '2026-01-01'
          usage_model        = 'standard'
          logpush            = $false
          observability      = @{ enabled = $true }
        })
      } | ConvertTo-Json -Depth 10 -Compress)
    }
  }

  if ($Url -match "/accounts/$fakeAcct/workers/scripts/rblvnt-agents/deployments$") {
    return [PSCustomObject]@{
      StatusCode = 200
      Body = (@{
        success = $true
        result  = @{
          deployments = @(@{
            id           = 'dep-1'
            author_email = 'secret-owner@example.com'
            versions     = @(@{ version_id = '84e80030'; percentage = 100 })
          })
        }
      } | ConvertTo-Json -Depth 10 -Compress)
    }
  }

  if ($Url -match "/accounts/$fakeAcct/workers/scripts/rblvnt-agents/versions\?per_page=3$") {
    return [PSCustomObject]@{
      StatusCode = 200
      Body = (@{
        success = $true
        result  = @{ items = @(@{ id = '84e80030'; number = 12 }) }
      } | ConvertTo-Json -Depth 10 -Compress)
    }
  }

  if ($Url -match "/accounts/$fakeAcct/workers/scripts/rblvnt-agents/schedules$") {
    return [PSCustomObject]@{
      StatusCode = 200
      Body = (@{
        success = $true
        result  = @{ schedules = @() }
      } | ConvertTo-Json -Depth 10 -Compress)
    }
  }

  if ($Url -match "/accounts/$fakeAcct/workers/scripts/rblvnt-agents/settings$") {
    return [PSCustomObject]@{
      StatusCode = 200
      Body = (@{
        success = $true
        result  = @{
          compatibility_date = '2026-01-01'
          bindings           = @(
            @{ name = 'OBS'; type = 'd1'; id = 'd1-binding-id' },
            @{ name = 'PUBLIC_URL'; type = 'plain_text'; text = 'should-be-redacted' },
            @{ name = 'API_KEY'; type = 'secret_text'; secret = 'super-secret-value' }
          )
        }
      } | ConvertTo-Json -Depth 10 -Compress)
    }
  }

  if ($Url -match "/accounts/$fakeAcct/workers/observability/usage\?from=\d+&to=\d+&tz=") {
    return [PSCustomObject]@{
      StatusCode = 200
      Body = (@{
        success = $true
        result  = @{
          events    = 42
          breakdown = @(@{ bin = '2026-12-22T00:00:00Z'; dataset = 'cloudflare-workers'; service = 'rblvnt-agents'; count = 42; eventSize = 10240 })
        }
      } | ConvertTo-Json -Depth 10 -Compress)
    }
  }

  if ($Url -match "/accounts/$fakeAcct/workers/observability/agents/traces\?service=rblvnt-agents&limit=5$") {
    return [PSCustomObject]@{
      StatusCode = 200
      Body = (@{
        success = $true
        result  = @()
      } | ConvertTo-Json -Depth 10 -Compress)
    }
  }

  if ($Url -match "/accounts/$fakeAcct/workers/observability/telemetry/query$") {
    return [PSCustomObject]@{
      StatusCode = 200
      Body = (@{
        success = $true
        result  = @{
          run = @{
            id        = 'run-1'
            accountId = $fakeAcct
            userId    = 'user-secret-id'
            dry       = $true
            status    = 'COMPLETED'
          }
          events = @{
            count  = 1
            events = @(@{
              dataset   = 'cloudflare-workers'
              timestamp = 1797950000000
              source    = @{
                headers = @{
                  authorization = "Bearer $fakeTok"
                  cookie        = 'session=xyz'
                  host          = 'agents.rblvnt.com'
                }
                note = "Account $fakeAcct contact admin@example.com"
              }
              '$metadata' = @{
                service    = 'rblvnt-agents'
                statusCode = 200
                level      = 'info'
              }
            })
          }
        }
      } | ConvertTo-Json -Depth 15 -Compress)
    }
  }

  if ($Url -match "/accounts/$fakeAcct/workers/scripts/redirect-worker/deployments$") {
    return [PSCustomObject]@{
      StatusCode = 302
      Body       = ''
    }
  }

  return [PSCustomObject]@{
    StatusCode = 403
    Body       = '{"success":false,"errors":[{"code":10000,"message":"Authentication error for ' + $fakeAcct + ' Bearer ' + $fakeTok + ' owner@example.com"}]}'
  }
}

try {
  # 1. MCP Handshake & Notifications
  $initJson = Handle-McpLine -Line '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","clientInfo":{"name":"test"}}}'
  $initObj = $initJson | ConvertFrom-Json
  Assert-True ($initObj.result.protocolVersion -eq '2025-03-26') 'initialize negotiates supported protocol version'
  Assert-True ($initObj.result.serverInfo.name -eq 'rblvnt-cloudflare-ro') 'initialize reports server name'

  $notifReply = Handle-McpLine -Line '{"jsonrpc":"2.0","method":"notifications/initialized"}'
  Assert-True ($null -eq $notifReply) 'notifications/initialized produces no response'

  $pingObj = (Handle-McpLine -Line '{"jsonrpc":"2.0","id":2,"method":"ping"}') | ConvertFrom-Json
  Assert-True ($null -ne $pingObj.result) 'ping returns empty result object'

  # 2. tools/list — exactly 8 read-only tools, zero zone/DNS/D1/write tools
  $listObj = (Handle-McpLine -Line '{"jsonrpc":"2.0","id":3,"method":"tools/list"}') | ConvertFrom-Json
  $toolNames = @($listObj.result.tools | ForEach-Object { $_.name })
  Assert-True ($toolNames.Count -eq 8) 'tools/list exposes exactly 8 tools'
  Assert-True (@($toolNames | Where-Object { $_ -match '(zone|dns|d1|delete|write|update|put|patch|token|kv|r2|upload|create)' }).Count -eq 0) 'tools/list excludes all zone/DNS/D1/write/token tools'
  $allReadOnly = (@($listObj.result.tools | Where-Object { $_.annotations.readOnlyHint -eq $true -and $_.annotations.destructiveHint -eq $false })).Count -eq 8
  Assert-True $allReadOnly 'all 8 tools have readOnlyHint=true and destructiveHint=false'

  # 3. Allowlist Enforcement (positive + negative cases)
  Assert-True (Assert-AllowedCloudflareRequest -Method 'GET' -Url "https://api.cloudflare.com/client/v4/accounts/$fakeAcct/workers/scripts/rblvnt-agents/deployments") 'allowlist permits Worker deployments GET'
  Assert-True (Assert-AllowedCloudflareRequest -Method 'POST' -Url "https://api.cloudflare.com/client/v4/accounts/$fakeAcct/workers/observability/telemetry/query" -BodyJson '{"dry":true}') 'allowlist permits telemetry/query POST with dry=true'

  Assert-Throws { Assert-AllowedCloudflareRequest -Method 'GET' -Url 'https://api.cloudflare.com/client/v4/zones' } 'excluded|not in the read-only allowlist' 'allowlist rejects GET /zones'
  Assert-Throws { Assert-AllowedCloudflareRequest -Method 'GET' -Url "https://api.cloudflare.com/client/v4/zones/$fakeAcct/dns_records" } 'excluded|not in the read-only allowlist' 'allowlist rejects DNS records'
  Assert-Throws { Assert-AllowedCloudflareRequest -Method 'GET' -Url "https://api.cloudflare.com/client/v4/accounts/$fakeAcct/d1/database" } 'excluded|not in the read-only allowlist' 'allowlist rejects D1 database endpoint'
  Assert-Throws { Assert-AllowedCloudflareRequest -Method 'GET' -Url "https://api.cloudflare.com/client/v4/accounts/$fakeAcct/tokens" } 'excluded|not in the read-only allowlist' 'allowlist rejects account tokens endpoint'
  Assert-Throws { Assert-AllowedCloudflareRequest -Method 'GET' -Url "https://api.cloudflare.com/client/v4/accounts/$fakeAcct/workers/scripts/rblvnt-agents" } 'not in the read-only allowlist' 'allowlist rejects raw Worker script source download'
  Assert-Throws { Assert-AllowedCloudflareRequest -Method 'POST' -Url "https://api.cloudflare.com/client/v4/accounts/$fakeAcct/workers/observability/telemetry/query" -BodyJson '{"dry":false}' } 'dry=true' 'allowlist rejects telemetry/query with dry=false'
  Assert-Throws { Assert-AllowedCloudflareRequest -Method 'POST' -Url "https://api.cloudflare.com/client/v4/accounts/$fakeAcct/workers/observability/telemetry/query" -BodyJson '{}' } 'dry=true' 'allowlist rejects telemetry/query missing dry'
  Assert-Throws { Assert-AllowedCloudflareRequest -Method 'DELETE' -Url "https://api.cloudflare.com/client/v4/accounts/$fakeAcct/workers/scripts/rblvnt-agents" } 'not permitted' 'allowlist rejects DELETE method'
  Assert-Throws { Assert-AllowedCloudflareRequest -Method 'GET' -Url 'https://evil.example.com/client/v4/accounts' } 'api\.cloudflare\.com' 'allowlist rejects non-Cloudflare host'
  Assert-Throws { Assert-AllowedCloudflareRequest -Method 'GET' -Url "https://api.cloudflare.com/client/v4/accounts/$fakeAcct/workers/scripts/..%2f..%2fd1/deployments" } 'forbidden|not in the read-only allowlist' 'allowlist rejects encoded path traversal'

  # 4. Tool Execution: cf_list_workers & single-element array serialization check
  $lwRaw = Handle-McpLine -Line '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"cf_list_workers","arguments":{}}}'
  $lwObj = $lwRaw | ConvertFrom-Json
  Assert-True ($lwObj.result.isError -eq $false) 'cf_list_workers succeeds'
  Assert-True ($lwObj.result.content.Count -eq 1 -and $lwObj.result.content[0].type -eq 'text') 'tools/call content is a 1-element array of text blocks (not nested)'
  $lwPayload = $lwObj.result.content[0].text | ConvertFrom-Json
  Assert-True ($lwPayload.count -eq 1 -and $lwPayload.workers[0].id -eq 'rblvnt-agents') 'cf_list_workers returns worker metadata'

  # 5. Tool Execution: cf_worker_deployments redacts author_email
  $depRaw = Handle-McpLine -Line '{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"cf_worker_deployments","arguments":{"script_name":"rblvnt-agents"}}}'
  Assert-True ($depRaw -notmatch 'secret-owner@example\.com') 'cf_worker_deployments redacts author_email'
  Assert-True ($depRaw -notmatch [Regex]::Escape($fakeAcct)) 'cf_worker_deployments never leaks accountId'

  # 6. Tool Execution: cf_worker_settings strips binding values
  $setRaw = Handle-McpLine -Line '{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"cf_worker_settings","arguments":{"script_name":"rblvnt-agents"}}}'
  Assert-True ($setRaw -notmatch 'should-be-redacted' -and $setRaw -notmatch 'super-secret-value') 'cf_worker_settings redacts plain_text and secret_text binding values'
  Assert-True ($setRaw -match 'REDACTED_BINDING_VALUE' -and $setRaw -match 'PUBLIC_URL') 'cf_worker_settings preserves binding names while redacting values'

  # 7. Tool Execution: cf_observability_usage sends required from/to params
  $useRaw = Handle-McpLine -Line '{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"cf_observability_usage","arguments":{"hours":48,"tz":"UTC"}}}'
  $useObj = ($useRaw | ConvertFrom-Json).result.content[0].text | ConvertFrom-Json
  Assert-True ($useObj.ok -eq $true -and $useObj.result.events -eq 42) 'cf_observability_usage returns event counts'
  $lastUsageReq = $script:RecordedRequests | Where-Object { $_.Url -match '/workers/observability/usage\?' } | Select-Object -Last 1
  Assert-True ($null -ne $lastUsageReq -and $lastUsageReq.Url -match 'from=\d+&to=\d+&tz=UTC') 'cf_observability_usage includes required from/to ms query params'

  # 8. Tool Execution: cf_observability_query forces dry=true and redacts secrets/headers/accountId/email
  $qRaw = Handle-McpLine -Line '{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"cf_observability_query","arguments":{"service":"rblvnt-agents","hours":24,"view":"events","limit":10}}}'
  $qObj = ($qRaw | ConvertFrom-Json).result.content[0].text | ConvertFrom-Json
  Assert-True ($qObj.ok -eq $true -and $qObj.dry -eq $true) 'cf_observability_query executes with dry=true'
  Assert-True ($qRaw -notmatch [Regex]::Escape($fakeTok)) 'cf_observability_query never leaks token'
  Assert-True ($qRaw -notmatch [Regex]::Escape($fakeAcct)) 'cf_observability_query redacts accountId from run and events'
  Assert-True ($qRaw -notmatch 'user-secret-id') 'cf_observability_query redacts userId'
  Assert-True ($qRaw -notmatch 'session=xyz') 'cf_observability_query redacts cookie headers'
  Assert-True ($qRaw -notmatch 'admin@example\.com') 'cf_observability_query redacts email addresses'
  $lastQueryReq = $script:RecordedRequests | Where-Object { $_.Url -match '/workers/observability/telemetry/query$' } | Select-Object -Last 1
  $sentQuery = $lastQueryReq.Body | ConvertFrom-Json
  Assert-True ($sentQuery.dry -eq $true -and $sentQuery.parameters.filters[0].key -eq '$metadata.service' -and $sentQuery.parameters.filters[0].value -eq 'rblvnt-agents') 'cf_observability_query enforces dry=true and service filter on wire'

  # 9. Remaining tools (versions, schedules, traces, calculations query) & error sanitization
  $verRaw = Handle-McpLine -Line '{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"cf_worker_versions","arguments":{"script_name":"rblvnt-agents","per_page":3}}}'
  Assert-True (($verRaw | ConvertFrom-Json).result.isError -eq $false) 'cf_worker_versions succeeds with bounded per_page'

  $schRaw = Handle-McpLine -Line '{"jsonrpc":"2.0","id":12,"method":"tools/call","params":{"name":"cf_worker_schedules","arguments":{"script_name":"rblvnt-agents"}}}'
  Assert-True (($schRaw | ConvertFrom-Json).result.isError -eq $false) 'cf_worker_schedules succeeds'

  $trcRaw = Handle-McpLine -Line '{"jsonrpc":"2.0","id":13,"method":"tools/call","params":{"name":"cf_observability_traces","arguments":{"service":"rblvnt-agents","limit":5}}}'
  Assert-True (($trcRaw | ConvertFrom-Json).result.isError -eq $false) 'cf_observability_traces succeeds'

  $calcRaw = Handle-McpLine -Line '{"jsonrpc":"2.0","id":14,"method":"tools/call","params":{"name":"cf_observability_query","arguments":{"service":"rblvnt-agents","view":"calculations","level":"error","status_code":500,"needle":"timeout","limit":15}}}'
  Assert-True (($calcRaw | ConvertFrom-Json).result.isError -eq $false) 'cf_observability_query calculations view succeeds'
  $calcReq = ($script:RecordedRequests | Where-Object { $_.Url -match '/telemetry/query$' } | Select-Object -Last 1).Body | ConvertFrom-Json
  Assert-True ($calcReq.dry -eq $true -and $calcReq.ignoreSeries -eq $true -and $calcReq.parameters.needle.isRegex -eq $false -and $calcReq.parameters.filters.Count -eq 3) 'cf_observability_query calculations builds dry=true + non-regex needle + 3 filters'

  # Cloudflare 403 error message redacts accountId, dummy token, Bearer header, and email
  $errRaw = Handle-McpLine -Line '{"jsonrpc":"2.0","id":15,"method":"tools/call","params":{"name":"cf_worker_deployments","arguments":{"script_name":"other-worker"}}}'
  $errObj = $errRaw | ConvertFrom-Json
  Assert-True (
    $errObj.result.isError -eq $true -and
    $errRaw -notmatch [Regex]::Escape($fakeAcct) -and
    $errRaw -notmatch [Regex]::Escape($fakeTok) -and
    $errRaw -notmatch 'owner@example\.com' -and
    $errRaw -match 'REDACTED_ACCOUNT_ID' -and
    $errRaw -match 'REDACTED_EMAIL'
  ) 'HTTP 403 error response redacts accountId, dummy token, and email'

  # HTTP 3xx redirects are explicitly rejected and AllowAutoRedirect is disabled in transport
  Assert-True ($serverSource -match 'AllowAutoRedirect\s*=\s*\$false') 'default HTTP transport disables automatic redirects (AllowAutoRedirect = $false)'
  $redirRaw = Handle-McpLine -Line '{"jsonrpc":"2.0","id":17,"method":"tools/call","params":{"name":"cf_worker_deployments","arguments":{"script_name":"redirect-worker"}}}'
  $redirObj = $redirRaw | ConvertFrom-Json
  Assert-True ($redirObj.result.isError -eq $true -and $redirRaw -match '302' -and $redirRaw -match 'redirect') 'HTTP 302 redirect response is explicitly rejected'

  # Missing token returns clean error without throwing unhandled exception
  $env:CF_RO_STEVE_TOKEN = ''
  $noTokRaw = Handle-McpLine -Line '{"jsonrpc":"2.0","id":16,"method":"tools/call","params":{"name":"cf_list_workers","arguments":{}}}'
  $env:CF_RO_STEVE_TOKEN = $fakeTok
  Assert-True (($noTokRaw | ConvertFrom-Json).result.isError -eq $true -and $noTokRaw -match 'Missing CF_RO_STEVE_TOKEN') 'missing CF_RO_STEVE_TOKEN returns clean MCP tool error'

  # 10. Input validation & unknown tool errors
  $badScriptRaw = Handle-McpLine -Line '{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"cf_worker_deployments","arguments":{"script_name":"../d1/database"}}}'
  $badScriptObj = $badScriptRaw | ConvertFrom-Json
  Assert-True ($badScriptObj.result.isError -eq $true) 'invalid script_name path traversal is rejected'

  $unknownToolObj = (Handle-McpLine -Line '{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"cf_list_zones","arguments":{}}}') | ConvertFrom-Json
  Assert-True ($unknownToolObj.error.code -eq -32601) 'unknown/excluded zone tool returns JSON-RPC -32601'

  # 11. End-to-end child process stdio smoke test (portable across pwsh on Linux/macOS and Windows PowerShell 5.1/7)
  function Resolve-CurrentPowerShellExecutable {
    try {
      $procPath = [Diagnostics.Process]::GetCurrentProcess().MainModule.FileName
      if (-not [string]::IsNullOrWhiteSpace($procPath) -and (Test-Path -LiteralPath $procPath)) {
        $leaf = [IO.Path]::GetFileName($procPath).ToLowerInvariant()
        if ($leaf -in @('pwsh', 'pwsh.exe', 'powershell.exe', 'powershell')) {
          return $procPath
        }
      }
    } catch {
      # Fall through to edition-aware lookup
    }
    if ($PSVersionTable.PSEdition -eq 'Core') {
      $pwshCmd = Get-Command 'pwsh' -ErrorAction SilentlyContinue
      if ($pwshCmd) { return $pwshCmd.Source }
    }
    $winPs = Get-Command 'powershell.exe' -ErrorAction SilentlyContinue
    if ($winPs) { return $winPs.Source }
    $fallbackPwsh = Get-Command 'pwsh' -ErrorAction SilentlyContinue
    if ($fallbackPwsh) { return $fallbackPwsh.Source }
    throw 'Unable to resolve current PowerShell executable for stdio subprocess smoke test.'
  }

  $psExe = Resolve-CurrentPowerShellExecutable
  $escapedPath = $ServerPath.Replace("'", "''")
  $bootstrapCmd = "`$ProgressPreference = 'SilentlyContinue'; & ([ScriptBlock]::Create([IO.File]::ReadAllText('$escapedPath', [Text.Encoding]::UTF8)))"
  $encodedCmd = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($bootstrapCmd))

  $psi = New-Object Diagnostics.ProcessStartInfo
  $psi.FileName = $psExe
  $psi.Arguments = "-NoProfile -NonInteractive -OutputFormat Text -EncodedCommand $encodedCmd"
  $psi.UseShellExecute = $false
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = [Text.Encoding]::UTF8
  $psi.StandardErrorEncoding = [Text.Encoding]::UTF8
  $psi.CreateNoWindow = $true
  $proc = [Diagnostics.Process]::Start($psi)
  try {
    $proc.StandardInput.WriteLine('{"jsonrpc":"2.0","id":100,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}')
    $proc.StandardInput.WriteLine('{"jsonrpc":"2.0","method":"notifications/initialized"}')
    $proc.StandardInput.WriteLine('{"jsonrpc":"2.0","id":101,"method":"tools/list"}')
    $proc.StandardInput.Close()
    $stdout = $proc.StandardOutput.ReadToEnd()
    $stderr = $proc.StandardError.ReadToEnd()
    $exited = $proc.WaitForExit(15000)
    $lines = @($stdout -split "`r?`n" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    Assert-True ($exited -and $proc.ExitCode -eq 0 -and [string]::IsNullOrWhiteSpace($stderr)) "child stdio process ($psExe) exits 0 cleanly (stderr='$stderr')"
    Assert-True ($lines.Count -eq 2) "child stdio process outputs exactly 2 JSON-RPC lines (got $($lines.Count))"
    if ($lines.Count -eq 2) {
      $l1 = $lines[0] | ConvertFrom-Json
      $l2 = $lines[1] | ConvertFrom-Json
      Assert-True ($l1.id -eq 100 -and $l1.result.protocolVersion -eq '2025-06-18' -and $l2.id -eq 101 -and $l2.result.tools.Count -eq 8) 'child stdio process completes initialize + tools/list over real stdin/stdout'
    }
  } finally {
    if (-not $proc.HasExited) { $proc.Kill() }
    $proc.Dispose()
  }

} finally {
  $env:CF_RO_STEVE_TOKEN = $prevTok
}

Write-Output "SUMMARY: Passed=$($script:Passed) Failed=$($script:Failed)"
if ($script:Failed -gt 0) {
  exit 1
}
exit 0
