# Installs the CircuitNinja CLI on Windows: a standalone binary, no runtime needed.
#
#   irm https://github.com/CircuitNinjaPCB/circuitninja-cli/releases/latest/download/install.ps1 | iex
#
# CIRCUITNINJA_INSTALL_DIR    where to install (default %LOCALAPPDATA%\Programs\circuitninja)
# CIRCUITNINJA_VERSION        a release such as 1.2.3 (default: the latest)
# CIRCUITNINJA_DOWNLOAD_URL   the release address, for mirrors
# CIRCUITNINJA_NO_MODIFY_PATH set to 1 to leave PATH alone
#
# Runs in Windows PowerShell 5.1 and PowerShell 7. It never calls `exit`: run
# through `iex`, that would close the user's window. See docs/contract.md "Install".

function Install-CircuitNinja {
	$ErrorActionPreference = 'Stop'
	# Invoke-WebRequest draws a progress bar per chunk in 5.1, which makes it slow.
	$ProgressPreference = 'SilentlyContinue'
	[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

	$name = 'circuitninja'
	$alias = 'cn-cli'
	$releases = $env:CIRCUITNINJA_DOWNLOAD_URL
	if (-not $releases) { $releases = 'https://github.com/CircuitNinjaPCB/circuitninja-cli/releases' }
	$installDir = $env:CIRCUITNINJA_INSTALL_DIR
	if (-not $installDir) { $installDir = Join-Path $env:LOCALAPPDATA 'Programs\circuitninja' }
	$version = $env:CIRCUITNINJA_VERSION
	if ($version) { $base = "$releases/download/v$($version.TrimStart('v'))" } else { $base = "$releases/latest/download" }

	$asset = "$name-windows-$(Get-Arch).zip"
	$work = Join-Path ([IO.Path]::GetTempPath()) ("$name-" + [Guid]::NewGuid().ToString('N'))
	New-Item -ItemType Directory -Path $work | Out-Null
	$staged = $null
	try {
		Save-Url "$base/$asset" (Join-Path $work $asset)
		Save-Url "$base/SHA256SUMS" (Join-Path $work 'SHA256SUMS')
		Assert-Checksum $work $asset
		Expand-Archive -Path (Join-Path $work $asset) -DestinationPath (Join-Path $work 'x') -Force
		$binary = Join-Path $work "x\$name.exe"
		if (-not (Test-Path $binary)) { throw "circuitninja install: $asset does not hold $name.exe" }

		try {
			New-Item -ItemType Directory -Path $installDir -Force | Out-Null
			$installDir = (Resolve-Path $installDir).Path
			# Staged beside the target and run once there: only a binary that
			# starts replaces the previous one.
			$staged = Join-Path $installDir "$name.new.exe"
			Copy-Item $binary $staged -Force
		} catch {
			throw "circuitninja install: cannot write to $installDir. Choose a directory you own with `$env:CIRCUITNINJA_INSTALL_DIR."
		}
		# 5.1 turns a native program's stderr into errors, which 'Stop' would throw.
		# A build for another processor does not start at all: that throws.
		$ErrorActionPreference = 'Continue'
		try {
			$check = & $staged --version 2>&1 | Out-String
			$started = $LASTEXITCODE -eq 0
		} catch {
			$check = ($_.Exception.Message -split "`r?`n")[0]
			$started = $false
		}
		$ErrorActionPreference = 'Stop'
		if (-not $started) {
			throw "circuitninja install: the CLI does not start on this machine: $($check.Trim()) Nothing was installed."
		}
		Set-Binary $staged (Join-Path $installDir "$name.exe")
		$staged = $null
		$aliasStaged = Join-Path $installDir "$alias.new.exe"
		Copy-Item (Join-Path $installDir "$name.exe") $aliasStaged -Force
		Set-Binary $aliasStaged (Join-Path $installDir "$alias.exe")

		Write-Host "Installed $(Join-Path $installDir "$name.exe") (also as $alias.exe)."
		Add-ToPath $installDir
		Write-Host "Next: $name +login"
	} finally {
		Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
		if ($staged) { Remove-Item $staged -Force -ErrorAction SilentlyContinue }
	}
}

function Get-Arch {
	# The system's processor, not this process's: an x64 PowerShell emulated on
	# an Arm machine still gets the arm64 build. PROCESSOR_ARCHITECTURE, the
	# fallback for an old .NET, names the process's own.
	$arch = $null
	try { $arch = [Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString() } catch {}
	if (-not $arch) { $arch = $env:PROCESSOR_ARCHITECTURE }
	switch ($arch) {
		{ $_ -in 'X64', 'AMD64' } { return 'x64' }
		{ $_ -in 'Arm64', 'ARM64' } { return 'arm64' }
		default { throw "circuitninja install: no build for the $arch processor. See https://github.com/CircuitNinjaPCB/circuitninja-cli for other ways to install." }
	}
}

function Save-Url([string] $url, [string] $path) {
	try {
		Invoke-WebRequest -Uri $url -OutFile $path -UseBasicParsing
	} catch {
		throw "circuitninja install: cannot download $url"
	}
}

function Assert-Checksum([string] $dir, [string] $asset) {
	$expected = $null
	foreach ($line in Get-Content (Join-Path $dir 'SHA256SUMS')) {
		$parts = $line -split '\s+', 2
		if ($parts.Count -eq 2 -and ($parts[1] -eq $asset -or $parts[1] -eq "*$asset")) { $expected = $parts[0].ToLower() }
	}
	if (-not $expected) { throw "circuitninja install: SHA256SUMS lists no checksum for $asset" }
	$actual = (Get-FileHash -Algorithm SHA256 -Path (Join-Path $dir $asset)).Hash.ToLower()
	if ($actual -ne $expected) { throw "circuitninja install: checksum mismatch for ${asset}: the download is damaged. Nothing was installed." }
}

# A running .exe cannot be overwritten but can be renamed: the old one steps
# aside, the new one takes its name, and the old one goes when it can.
function Set-Binary([string] $source, [string] $target) {
	$old = "$target.old"
	Remove-Item $old -Force -ErrorAction SilentlyContinue
	if (Test-Path $target) { Move-WhenFree $target $old }
	Move-WhenFree $source $target
	Remove-Item $old -Force -ErrorAction SilentlyContinue
}

# An antivirus scans a new .exe and holds it open for a moment, so a move right
# after the unpacking can fail with "being used by another process"; it retries
# for up to about 10 seconds before giving up.
function Move-WhenFree([string] $from, [string] $to) {
	$attempts = 20
	for ($i = 1; ; $i++) {
		try {
			Move-Item $from $to -Force -ErrorAction Stop
			return
		} catch {
			if ($i -ge $attempts) { throw }
			Start-Sleep -Milliseconds 500
		}
	}
}

function Add-ToPath([string] $dir) {
	$normal = $dir.TrimEnd('\')
	$onPath = @($env:Path -split ';' | Where-Object { $_ -and $_.TrimEnd('\') -ieq $normal }).Count -gt 0
	if ($onPath) { return }
	if ($env:CIRCUITNINJA_NO_MODIFY_PATH -eq '1') {
		Write-Host "$dir is not on your PATH. Add it with:"
		Write-Host "  [Environment]::SetEnvironmentVariable('Path', `"$dir;`" + [Environment]::GetEnvironmentVariable('Path', 'User'), 'User')"
		return
	}
	$user = [Environment]::GetEnvironmentVariable('Path', 'User')
	$inUser = @($user -split ';' | Where-Object { $_ -and $_.TrimEnd('\') -ieq $normal }).Count -gt 0
	if (-not $inUser) {
		if ($user) { $user = "$dir;$user" } else { $user = $dir }
		[Environment]::SetEnvironmentVariable('Path', $user, 'User')
	}
	$env:Path = "$dir;$env:Path"
	Write-Host "Added $dir to your PATH; new terminals see it too."
}

Install-CircuitNinja
