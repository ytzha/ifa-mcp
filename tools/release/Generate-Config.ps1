param([string]$ProfileDir)
$ErrorActionPreference = 'Stop'
$exe = Join-Path $PSScriptRoot 'ifa-mcp.exe'
if (!(Test-Path -LiteralPath $exe -PathType Leaf)) { throw 'Extract the complete ZIP before running this script.' }
$exePath = [IO.Path]::GetFullPath($exe).Replace('\','/')
$basePath = [IO.Path]::GetFullPath($PSScriptRoot).Replace('\','/')
$quotedExe = "'" + $exePath.Replace("'", "''") + "'"
$quotedBase = "'" + $basePath.Replace("'", "''") + "'"
$patch = @"
- insert:
    - id: ifa-mcp-client
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        transport: stdio
        serverName: ifa
        command: $quotedExe
        args: []
        cwd: $quotedBase
        env:
          IFA_PHASE: P2
          IFA_CLIENT_PROFILE: dsh
        failOnStartupError: true
        toolCallTimeoutMs: 120000
        reconnect:
          enabled: false
"@
$utf8 = New-Object System.Text.UTF8Encoding($false)
[IO.File]::WriteAllText((Join-Path $PSScriptRoot 'dsh-cordis.patch.generated.yml'), $patch + "`n", $utf8)
$generic = @{ mcpServers = @{ ifa = @{ command=$exePath; args=@(); cwd=$basePath; env=@{IFA_PHASE='P2';IFA_CLIENT_PROFILE='dsh'} } } } | ConvertTo-Json -Depth 8
[IO.File]::WriteAllText((Join-Path $PSScriptRoot 'mcp.generated.json'), $generic + "`n", $utf8)
Write-Output 'Generated dsh-cordis.patch.generated.yml and mcp.generated.json with absolute paths.'
if ($ProfileDir) {
    $profile = (Resolve-Path -LiteralPath $ProfileDir).Path
    if (!(Test-Path -LiteralPath (Join-Path $profile 'package.json') -PathType Leaf)) { throw 'ProfileDir must be an existing DSH profile containing package.json.' }
    $target = Join-Path $profile 'cordis.patch.yml'
    $original = if (Test-Path -LiteralPath $target) { [IO.File]::ReadAllText($target) } else { '' }
    if ($original -match 'ifa-mcp-client|serverName:[ ]*.*ifa') { throw 'An ifa MCP entry already exists. Review and update it manually; no profile changes made.' }
    if ($original.Trim() -and $original.Trim() -ne '[]' -and $original -notmatch '(?m)^-[ ]') { throw 'Existing YAML is not a patch list. Merge the generated row manually; no profile changes made.' }
    if ($original) { Copy-Item -LiteralPath $target -Destination ($target + '.backup-' + (Get-Date -Format 'yyyyMMdd-HHmmss-ffff')) }
    $prefix = if ($original.Trim() -eq '[]') { '' } else { $original.TrimEnd() }
    [IO.File]::WriteAllText($target, $prefix + "`n" + $patch + "`n", $utf8)
    Write-Output "Installed the ifa MCP row into: $target"
    Write-Output 'Restart the selected DSH profile/session to discover the tools.'
}
