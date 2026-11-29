# Installs from a built release with its own install.ps1, as `irm | iex` does,
# and checks that this machine got the expected platform's binary, that it
# runs, and that its directory reached the user's PATH. Used by the Release
# workflow on each Windows platform.
#
#   pwsh scripts/smoke-install.ps1 <release-dir> <platform>
param([string] $Release, [string] $Platform)
$ErrorActionPreference = 'Stop'

$listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
$listener.Start()
$port = $listener.LocalEndpoint.Port
$listener.Stop()
$server = Start-Process python -ArgumentList '-m', 'http.server', $port, '--bind', '127.0.0.1', '--directory', $Release -PassThru -NoNewWindow
try {
	$url = "http://127.0.0.1:$port"
	$ready = $false
	foreach ($attempt in 1..30) {
		try { Invoke-WebRequest "$url/latest/download/SHA256SUMS" -UseBasicParsing | Out-Null; $ready = $true; break } catch { Start-Sleep 1 }
	}
	if (-not $ready) { throw 'the release server did not start' }

	$env:LOCALAPPDATA = Join-Path ([IO.Path]::GetTempPath()) ("smoke-" + [Guid]::NewGuid().ToString('N'))
	$env:CIRCUITNINJA_DOWNLOAD_URL = $url
	Invoke-RestMethod "$url/latest/download/install.ps1" | Invoke-Expression

	$dir = Join-Path $env:LOCALAPPDATA 'Programs\circuitninja'
	$version = & (Join-Path $dir 'cn-cli.exe') --version --json | ConvertFrom-Json
	if ($LASTEXITCODE -ne 0 -or -not $version.version) { throw 'cn-cli.exe does not run' }
	# The same session sees the new PATH, and so does the user's registry entry.
	& circuitninja --version | Out-Null
	if (-not ([Environment]::GetEnvironmentVariable('Path', 'User') -split ';' -contains $dir)) { throw "$dir is not on the user's PATH" }

	$unpacked = Join-Path $env:LOCALAPPDATA 'unpacked'
	Expand-Archive (Join-Path $Release "latest/download/circuitninja-$Platform.zip") $unpacked
	$installed = (Get-FileHash (Join-Path $dir 'circuitninja.exe')).Hash
	if ($installed -ne (Get-FileHash (Join-Path $unpacked 'circuitninja.exe')).Hash) { throw "installed binary is not circuitninja-$Platform" }

	# The sign-in store on Windows: +logout of one environment rewrites the
	# credentials file under its lock, through a temporary file and a rename.
	$store = Join-Path $env:LOCALAPPDATA 'circuitninja\credentials.json'
	New-Item -ItemType Directory -Path (Split-Path $store) -Force | Out-Null
	Set-Content -Path $store -Value '{"prod":{"note":"kept"},"dev":{"note":"dropped"}}'
	& (Join-Path $dir 'circuitninja.exe') +logout --env dev --json | Out-Null
	if ($LASTEXITCODE -ne 0) { throw '+logout failed' }
	$left = Get-Content $store -Raw | ConvertFrom-Json
	if ($left.dev -or $left.prod.note -ne 'kept') { throw "+logout left $($left | ConvertTo-Json -Compress)" }
	if (Test-Path "$store.lock") { throw 'the lock file was left behind' }

	# Running it again replaces the installed binary in place.
	Invoke-RestMethod "$url/latest/download/install.ps1" | Invoke-Expression
	if ((Get-FileHash (Join-Path $dir 'circuitninja.exe')).Hash -ne $installed) { throw 'the second install left another binary' }
	Write-Host "ok: circuitninja-$Platform"
} finally {
	Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue
}
