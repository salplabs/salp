param([switch]$NoModifyPath)

$ErrorActionPreference = 'Stop'
$platform = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { throw 'Windows ARM64 is not published yet.' } else { 'windows-x86_64' }
$asset = "salp-$platform.tar.gz"
$releases = 'https://github.com/salplabs/salp/releases'
$root = if ($env:SALP_INSTALL_DIR) { $env:SALP_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'salp' }
$bin = Join-Path $root 'bin'
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("salp-install-" + [guid]::NewGuid())
New-Item -ItemType Directory -Force -Path $tmp, $bin | Out-Null
try {
  $base = $env:SALP_RELEASE_BASE_URL
  if (!$base) {
    # GitHub redirects to the latest stable release, or to the list if there is none.
    $response = (Invoke-WebRequest "$releases/latest" -UseBasicParsing).BaseResponse
    # Windows PowerShell and PowerShell 7 name the final address differently.
    $latest = if ($response.ResponseUri) { $response.ResponseUri } else { $response.RequestMessage.RequestUri }
    if ("$latest" -match '/tag/([^/]+)$') { $tag = $Matches[1] } else {
      Invoke-WebRequest "$releases/download/channel-beta/latest.json" -OutFile (Join-Path $tmp 'latest.json')
      $version = (Get-Content (Join-Path $tmp 'latest.json') -Raw | ConvertFrom-Json).version
      if (!$version) { throw 'No published release was found.' }
      $tag = "v$version"
    }
    $base = "$releases/download/$tag"
  }
  Invoke-WebRequest "$base/$asset" -OutFile (Join-Path $tmp $asset)
  Invoke-WebRequest "$base/SHA256SUMS" -OutFile (Join-Path $tmp 'SHA256SUMS')
  $checksumLines = @(Get-Content (Join-Path $tmp 'SHA256SUMS') | Where-Object { $_ -match ('^[0-9a-fA-F]{64}\s+' + [regex]::Escape($asset) + '$') })
  if ($checksumLines.Count -ne 1) { throw 'Missing or ambiguous release checksum.' }
  $expected = ($checksumLines[0] -split '\s+')[0]
  $actual = (Get-FileHash (Join-Path $tmp $asset) -Algorithm SHA256).Hash.ToLower()
  if (!$expected -or $expected.ToLower() -ne $actual) { throw 'Checksum verification failed.' }
  tar -xzf (Join-Path $tmp $asset) -C $tmp
  if ($LASTEXITCODE -ne 0) { throw 'Could not unpack release archive.' }
  foreach ($name in @('salp.exe', 'bedrock-LICENSE', 'bedrock-LICENSE.bridge-core', 'bedrock-LICENSE-DOCS', 'bedrock-README.md', 'LICENSE')) {
    if (!(Test-Path (Join-Path $tmp $name) -PathType Leaf)) { throw "Archive is missing $name." }
  }
  $bundles = @(Get-ChildItem -Path $tmp -Filter 'salp-bedrock-*.bin')
  if ($bundles.Count -ne 1) { throw 'Archive is missing its Bedrock resource.' }
  $savedData = $env:SALP_BEDROCK_DATA
  try {
    $env:SALP_BEDROCK_DATA = $bundles[0].FullName
    & (Join-Path $tmp 'salp.exe') check-data
    if ($LASTEXITCODE -ne 0) { throw 'Bedrock resource validation failed.' }
  } finally { $env:SALP_BEDROCK_DATA = $savedData }
  $destinationBundle = Join-Path $bin $bundles[0].Name
  if ((Test-Path $destinationBundle) -and ((Get-FileHash $destinationBundle).Hash -ne (Get-FileHash $bundles[0].FullName).Hash)) {
    throw 'Installed Bedrock resource conflicts with this release.'
  }
  Copy-Item $bundles[0].FullName (Join-Path $bin $bundles[0].Name) -Force
  foreach ($name in @('bedrock-LICENSE', 'bedrock-LICENSE.bridge-core', 'bedrock-LICENSE-DOCS', 'bedrock-README.md', 'LICENSE')) {
    Copy-Item (Join-Path $tmp $name) (Join-Path $bin $name) -Force
  }
  Copy-Item (Join-Path $tmp 'salp.exe') (Join-Path $bin 'salp.exe') -Force
  New-Item -ItemType File -Force -Path (Join-Path $root 'INSTALLER_MANAGED') | Out-Null
} finally { Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue }
if (!$NoModifyPath) {
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if (($userPath -split ';') -notcontains $bin) { [Environment]::SetEnvironmentVariable('Path', (@($userPath, $bin) | Where-Object { $_ }) -join ';', 'User') }
  # Only new terminals read the setting above.
  if (($env:Path -split ';') -notcontains $bin) { $env:Path = "$env:Path;$bin" }
}
Write-Output "Installed Salp to $bin\salp.exe. Run: salp --help"
