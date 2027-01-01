<#
.SYNOPSIS
  Publish the three parts of ScrutifAI that a PC downloads, and write where they are into cli/src/release.ts.

.DESCRIPTION
  The owner's one step at release time (PowerShell 7). It
    1. checks that the three parts are built on this PC, and shows their ids, build times and sizes,
    2. checks that Docker is signed in to the registry,
    3. gives each part, by the id it showed, its published name (docker tag) and uploads it (docker push),
    4. reads back the digest each part was published under, and its download size when the registry tells it,
    5. writes the release constant between the two marks in cli/src/release.ts.
  The file is written last, and only when all three parts are published. A run that stops early changes no file.
  Running it again with the same inputs is safe: an upload that is already there is not sent again.

  It never signs in, never downloads and never removes anything. Sign in yourself first: docker login <registry host>

.PARAMETER Registry
  Where the parts go, lower case, without a version: ghcr.io/scrutifai

.PARAMETER Version
  The version they are published under: 0.3.8   Use the version of the CLI package that will download them.

.PARAMETER WhatIf
  A dry run: every check is made, every command that would change something is printed, nothing is changed.

.PARAMETER SkipSignInCheck
  Do not look in Docker's settings for a sign-in before the upload (for a registry that Docker is signed in to in a
  way its settings file does not show). An upload that the registry refuses still stops the script.

.PARAMETER Docker
  The docker program. For tests.

.PARAMETER ReleaseFile
  The file to write. For tests.

.EXAMPLE
  pwsh scripts/publish_images.ps1 -Registry ghcr.io/scrutifai -Version 0.3.8 -WhatIf
  pwsh scripts/publish_images.ps1 -Registry ghcr.io/scrutifai -Version 0.3.8
#>
#Requires -Version 7.0
param(
  [Parameter(Mandatory)][string]$Registry,
  [Parameter(Mandatory)][string]$Version,
  [switch]$WhatIf,
  [switch]$SkipSignInCheck,
  [string]$Docker = 'docker',
  [string]$ReleaseFile = (Join-Path $PSScriptRoot '..' 'cli' 'src' 'release.ts')
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# The three parts: the name each has when it is built on this PC ("Build the images" in docs/install.md) and the
# name it is published under. cli/src/release.ts has the same names (BUILT_HERE, REPOS); cli/test holds them equal.
$Parts = @(
  @{ Part = 'server'; Local = 'scrutifai-server:open-dev'; Repo = 'scrutifai-server' }
  @{ Part = 'egress'; Local = 'scrutifai-egress:open-dev'; Repo = 'scrutifai-egress' }
  @{ Part = 'base'; Local = 'scrutifai-desktop-base:dev'; Repo = 'scrutifai-desktop-base' }
)
# The same two rules as REGISTRY and VERSION in cli/src/release.ts: what this script writes, the CLI accepts.
$RegistryRule = '^(?=[^\n]{1,200}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?(?:\/[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)*$'
$VersionRule = '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
$OpenMark = '// <release>'
$CloseMark = '// </release>'

function Stop-Publish {
  param([string[]]$Sentences)
  foreach ($s in $Sentences) { Write-Host $s }
  exit 1
}

# What Docker said, as plain letters, the last lines only.
function Get-LastLines {
  param([string[]]$Lines, [int]$Count = 6)
  @($Lines | Where-Object { $_ -and $_.Trim() } | Select-Object -Last $Count | ForEach-Object {
      $plain = $_ -creplace '[^\x20-\x7e]', ''
      if ($plain.Length -gt 300) { $plain.Substring(0, 300) } else { $plain }
    })
}

# One Docker command, with its arguments as a list (no shell reads them). -Show prints what it says as it runs.
function Invoke-Docker {
  param([string[]]$Arguments, [switch]$Show)
  $lines = [System.Collections.Generic.List[string]]::new()
  & $script:DockerPath @Arguments 2>&1 | ForEach-Object {
    $line = "$_"
    $lines.Add($line)
    if ($Show) { Write-Host "    $($line -creplace '[^\x20-\x7e]', '')" }
  }
  [pscustomobject]@{ Code = $LASTEXITCODE; Lines = $lines.ToArray() }
}

# The registry's host, as Docker's settings name it. A name without a dot or a port is an account on Docker Hub.
function Get-RegistryHost {
  param([string]$Name)
  $first = $Name.Split('/')[0]
  if ($first -match '[.:]' -or $first -eq 'localhost') { return $first }
  return 'docker.io'
}

# Whether Docker's settings file shows a sign-in to this host. Only the names are read, never a token.
function Test-SignedIn {
  param([string]$RegistryHost)
  $dir = if ($env:DOCKER_CONFIG) { $env:DOCKER_CONFIG } else { Join-Path $HOME '.docker' }
  $file = Join-Path $dir 'config.json'
  if (-not (Test-Path -LiteralPath $file)) { return $false }
  try { $config = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json -AsHashtable } catch { return $false }
  if ($config -isnot [System.Collections.IDictionary]) { return $false }
  $names = @()
  foreach ($key in 'auths', 'credHelpers') {
    if ($config.Contains($key) -and $config[$key] -is [System.Collections.IDictionary]) { $names += @($config[$key].Keys) }
  }
  $hub = 'docker.io', 'index.docker.io', 'registry-1.docker.io'
  foreach ($name in $names) {
    $there = ("$name" -replace '^https?://', '') -replace '/.*$', ''
    if ($there -eq $RegistryHost) { return $true }
    if ($RegistryHost -eq 'docker.io' -and $hub -contains $there) { return $true }
  }
  return $false
}

# The download size of a published part in MB, or 0 when the registry does not tell it in a way this script reads.
function Get-DownloadMb {
  param([string]$Remote, [string]$Repository)
  $sum = {
    param($manifest)
    if ($manifest -isnot [System.Collections.IDictionary] -or -not $manifest.Contains('layers')) { return 0 }
    $bytes = 0L
    foreach ($layer in @($manifest['layers'])) { $bytes += [long]$layer['size'] }
    if ($manifest.Contains('config') -and $manifest['config'] -is [System.Collections.IDictionary]) { $bytes += [long]$manifest['config']['size'] }
    return [int][math]::Round($bytes / 1MB)
  }
  try {
    $got = Invoke-Docker @('manifest', 'inspect', $Remote)
    if ($got.Code -ne 0) { return 0 }
    $manifest = ($got.Lines -join "`n") | ConvertFrom-Json -AsHashtable
    if ($manifest -is [System.Collections.IDictionary] -and $manifest.Contains('manifests')) {
      # a list, one entry per kind of PC: take the one for Linux on an ordinary PC, and ask for it by its digest
      $linux = @($manifest['manifests'] | Where-Object { $_['platform'] -and $_['platform']['os'] -eq 'linux' -and $_['platform']['architecture'] -eq 'amd64' }) | Select-Object -First 1
      if (-not $linux -or "$($linux['digest'])" -cnotmatch '^sha256:[0-9a-f]{64}$') { return 0 }
      $got = Invoke-Docker @('manifest', 'inspect', "$Repository@$($linux['digest'])")
      if ($got.Code -ne 0) { return 0 }
      $manifest = ($got.Lines -join "`n") | ConvertFrom-Json -AsHashtable
    }
    return (& $sum $manifest)
  } catch { return 0 }
}

# -- the inputs ------------------------------------------------------------------------------------------------------

if ($Registry -cnotmatch $RegistryRule -or $Registry.Contains("`n")) {
  Stop-Publish '-Registry is not a place Docker can publish to. It looks like: ghcr.io/scrutifai'
}
if ($Version -cnotmatch $VersionRule -or $Version.Contains("`n")) {
  # the example is the version of the command, which is the plain choice
  $example = '0.3.8'
  try { $example = "$((Get-Content -LiteralPath (Join-Path $PSScriptRoot '..' 'cli' 'package.json') -Raw | ConvertFrom-Json).version)" } catch { }
  if ($example -cnotmatch $VersionRule) { $example = '0.3.8' }
  Stop-Publish "-Version is not a version. It looks like: $example"
}
$found = Get-Command $Docker -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $found) { Stop-Publish 'Docker was not found on this PC.' }
$script:DockerPath = $found.Source

$ReleaseFile = [System.IO.Path]::GetFullPath($ReleaseFile)
if (-not (Test-Path -LiteralPath $ReleaseFile -PathType Leaf)) { Stop-Publish "$ReleaseFile is not there, so it cannot be written." }
$text = [System.IO.File]::ReadAllText($ReleaseFile)
$from = $text.IndexOf($OpenMark)
$to = $text.IndexOf($CloseMark)
$once = $from -ge 0 -and $to -gt $from -and $text.IndexOf($OpenMark, $from + 1) -lt 0 -and $text.IndexOf($CloseMark, $to + 1) -lt 0
if (-not $once) { Stop-Publish "$ReleaseFile does not have the two marks ($OpenMark and $CloseMark) once each, so it cannot be written." }

# -- the three parts on this PC --------------------------------------------------------------------------------------

Write-Host "Publishing ScrutifAI $Version to $Registry"
Write-Host ''
Write-Host 'The parts on this PC:'
foreach ($p in $Parts) {
  $got = Invoke-Docker @('image', 'inspect', '--format', '{{.Id}},{{.Size}},{{.Created}}', $p.Local)
  $said = $got.Lines -join "`n"
  if ($got.Code -ne 0) {
    if ($said -match 'No such image|No such object') {
      Stop-Publish "$($p.Local) is not built on this PC. Build it first: see `"Build the images`" in docs/install.md."
    }
    if ($said -match 'error during connect|Cannot connect to the Docker daemon|daemon is not running') {
      Stop-Publish 'Docker is not running. Start Docker Desktop, then run this again.'
    }
    Stop-Publish (@("Docker could not look at $($p.Local). Docker said:") + (Get-LastLines $got.Lines))
  }
  $answer = @($got.Lines | Where-Object { $_ -cmatch '^sha256:[0-9a-f]{64},[0-9]+,[0-9TZ:.+-]{1,40}$' }) | Select-Object -Last 1
  if (-not $answer) { Stop-Publish (@("Docker could not look at $($p.Local). Docker said:") + (Get-LastLines $got.Lines)) }
  $id, $size, $created = $answer.Split(',')
  # The id is what is published: the tag below is given to this id, not to whatever has the name by then.
  $p.Id = $id
  # When it was built, so that a part left from an older build is seen before it is published as the new version.
  $built = if ($created -cmatch '^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})[0-9:.]*(Z|[+-]\d{2}:\d{2})$') {
    "$($Matches[1]) $($Matches[2]) $(if ($Matches[3] -ceq 'Z') { 'UTC' } else { $Matches[3] })"
  } else { $created }
  $p.Remote = "$Registry/$($p.Repo):$Version"
  $p.Repository = "$Registry/$($p.Repo)"
  $gb = ([long]$size / 1GB).ToString('0.0', [cultureinfo]::InvariantCulture)
  Write-Host ('  {0,-30} {1}  built {2}  {3} GB on this PC  ->  {4}' -f $p.Local, $id.Substring(7, 12), $built, $gb, $p.Remote)
}
Write-Host ''

# -- signed in? ------------------------------------------------------------------------------------------------------

$registryHost = Get-RegistryHost $Registry
$login = if ($registryHost -eq 'docker.io') { 'docker login' } else { "docker login $registryHost" }
$onThisPc = $registryHost -match '^(localhost|127\.0\.0\.1)(:[0-9]+)?$'
if (-not $SkipSignInCheck -and -not $onThisPc -and -not (Test-SignedIn $registryHost)) {
  Stop-Publish @(
    "Docker is not signed in to $registryHost on this PC. Sign in first with: $login"
    'Then run this again. Nothing was published and nothing was changed.'
    'If Docker is signed in there in a way its settings file does not show, add: -SkipSignInCheck'
  )
}

# -- the dry run -----------------------------------------------------------------------------------------------------

if ($WhatIf) {
  Write-Host 'Dry run: nothing is changed. A real run would do this, in this order:'
  foreach ($p in $Parts) {
    Write-Host "  docker tag $($p.Id) $($p.Remote)"
    Write-Host "  docker push $($p.Remote)"
    Write-Host "  docker image inspect --format {{json .RepoDigests}} $($p.Remote)"
    Write-Host "  docker manifest inspect $($p.Remote)"
  }
  Write-Host "  write $ReleaseFile"
  Write-Host "    (the lines between the two marks: registry '$Registry', version '$Version', and the digest and size of each part)"
  exit 0
}

# -- tag, push, read back --------------------------------------------------------------------------------------------

$unchanged = "$ReleaseFile was not changed."
foreach ($p in $Parts) {
  Write-Host "Publishing $($p.Remote)"
  $tagged = Invoke-Docker @('tag', $p.Id, $p.Remote) # by the id that was read and shown above
  if ($tagged.Code -ne 0) {
    Stop-Publish (@("Docker could not give $($p.Local) the name $($p.Remote). Docker said:") + (Get-LastLines $tagged.Lines) + $unchanged)
  }
  $push = Invoke-Docker @('push', $p.Remote) -Show
  if ($push.Code -ne 0) {
    $said = $push.Lines -join "`n"
    if ($said -match 'denied|unauthorized|authentication required|no basic auth credentials|not logged in') {
      Stop-Publish @(
        "$registryHost did not take the upload: Docker is not signed in there, or this account may not publish to $Registry."
        "Sign in with: $login"
        $unchanged
      )
    }
    Stop-Publish (@("Docker could not publish $($p.Remote). Docker said:") + (Get-LastLines $push.Lines) + "$unchanged It is safe to run this again.")
  }
  # The digest: the registry's own answer in the push, or else the one digest Docker lists for this name.
  $answered = @($push.Lines | ForEach-Object { if ($_ -cmatch 'digest: (sha256:[0-9a-f]{64})') { $Matches[1] } }) | Select-Object -Last 1
  $listed = @()
  $back = Invoke-Docker @('image', 'inspect', '--format', '{{json .RepoDigests}}', $p.Remote)
  if ($back.Code -eq 0) {
    try {
      $listed = @(($back.Lines -join "`n") | ConvertFrom-Json | Where-Object { "$_".StartsWith("$($p.Repository)@") } |
          ForEach-Object { "$_".Substring($p.Repository.Length + 1) } | Where-Object { $_ -cmatch '^sha256:[0-9a-f]{64}$' })
    } catch { $listed = @() }
  }
  $digest = if ($answered) { $answered } elseif ($listed.Count -eq 1) { $listed[0] } else { $null }
  if (-not $digest) {
    Stop-Publish @("Docker did not say under which digest $($p.Remote) was published.", "$unchanged It is safe to run this again.")
  }
  $p.Digest = $digest
  $p.Mb = Get-DownloadMb $p.Remote $p.Repository
  Write-Host "  published as $($p.Repository)@$digest"
  if ($p.Mb -le 0) { Write-Host "  The download size of $($p.Repo) could not be read. The line a person sees while it downloads will show no size." }
}

# -- write the constant ----------------------------------------------------------------------------------------------

$nl = if ($text.Contains("`r`n")) { "`r`n" } else { "`n" }
$sizes = @($Parts | Where-Object { $_.Mb -gt 0 } | ForEach-Object { "$($_.Part): $($_.Mb)" })
$block = @(
  "$OpenMark written by scripts/publish_images.ps1. Do not edit by hand between the two marks."
  'export const RELEASE: Release = {'
  "  registry: '$Registry',"
  "  version: '$Version',"
  '  digests: {'
) + @($Parts | ForEach-Object { "    $($_.Part): '$($_.Digest)'," }) + @(
  '  },'
  $(if ($sizes.Count) { "  sizes: { $($sizes -join ', ') }," } else { '  sizes: {},' })
  '};'
  $CloseMark
)
$new = $text.Substring(0, $from) + ($block -join $nl) + $text.Substring($to + $CloseMark.Length)
[System.IO.File]::WriteAllText($ReleaseFile, $new, [System.Text.UTF8Encoding]::new($false))

Write-Host ''
Write-Host "Wrote $ReleaseFile"
Write-Host 'Next:'
Write-Host '  1. Look at the change:   git diff cli/src/release.ts'
Write-Host '  2. Run the tests:        cd cli; npm test'
Write-Host '  3. Commit that file, then publish the CLI and the desktop app from that commit.'
Write-Host '  4. On a PC without the parts, check a first start: npx scrutifai start'
exit 0
