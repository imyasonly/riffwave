# RiffWave In-App Update Helper (Windows PowerShell 5.1+ compatible)
# Parameters are supplied exclusively via RIFFWAVE_UPDATE_* environment variables
# to avoid quoting/escaping vulnerabilities with spaces or Unicode paths.
$ErrorActionPreference = 'Stop'

$ParentId   = if ($env:RIFFWAVE_UPDATE_PARENT) { [int]$env:RIFFWAVE_UPDATE_PARENT } else { 0 }
$Setup      = [string]$env:RIFFWAVE_UPDATE_SETUP
$Executable = [string]$env:RIFFWAVE_UPDATE_EXE
$Kind       = [string]$env:RIFFWAVE_UPDATE_KIND
$Expected   = ([string]$env:RIFFWAVE_UPDATE_SHA256).Trim().ToLowerInvariant()
$Relaunch   = [string]$env:RIFFWAVE_UPDATE_RELAUNCH
$ErrorLog   = [string]$env:RIFFWAVE_UPDATE_ERROR_LOG

$held = $null

function Get-StreamSha256([IO.Stream]$stream) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $bytes = $sha.ComputeHash($stream)
        return -join ($bytes | ForEach-Object { $_.ToString('x2') })
    } finally {
        $sha.Dispose()
    }
}

function Wait-AppExitedAndUnlocked([int]$parentPid, [string]$exePath, [int]$timeoutSeconds = 30) {
    $deadline = [DateTime]::UtcNow.AddSeconds($timeoutSeconds)
    if ($parentPid -gt 0) {
        $parent = Get-Process -Id $parentPid -ErrorAction SilentlyContinue
        if ($parent) {
            try { $null = $parent.WaitForExit($timeoutSeconds * 1000) } catch {}
        }
    }

    if (-not $exePath) { return }
    $dir = Split-Path -Parent $exePath
    if (-not $dir) { return }
    $prefix = [IO.Path]::GetFullPath($dir).TrimEnd([char]92) + [char]92

    while ([DateTime]::UtcNow -lt $deadline) {
        $alive = @(Get-Process -Name 'RiffWave', 'riffwave-desktop' -ErrorAction SilentlyContinue | Where-Object {
            $_.Path -and $_.Path.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)
        })
        if ($alive.Count -eq 0) { break }
        Start-Sleep -Milliseconds 250
    }

    while ([DateTime]::UtcNow -lt $deadline) {
        if (-not (Test-Path -LiteralPath $exePath)) { return }
        try {
            $probe = [IO.File]::Open($exePath, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
            $probe.Dispose()
            return
        } catch [UnauthorizedAccessException] {
            # Likely installed per-machine under Program Files without elevation yet (MSI will elevate).
            return
        } catch {
            Start-Sleep -Milliseconds 250
        }
    }
}

try {
    # Immediately strip helper env vars so neither installer nor relaunched app inherits them.
    Remove-Item -Path 'Env:RIFFWAVE_UPDATE_*' -ErrorAction SilentlyContinue

    if (-not $Setup -or -not (Test-Path -LiteralPath $Setup)) {
        throw 'Staged installer file not found.'
    }

    if ($Kind -ne 'interactive') {
        Wait-AppExitedAndUnlocked -parentPid $ParentId -exePath $Executable -timeoutSeconds 30
    }

    # Re-verify SHA-256 before launching installer to prevent tampering, then release file handle
    # immediately so Windows Defender / NSIS self-extractor never hit sharing violations.
    if (-not $Expected) {
        throw 'Missing expected SHA-256 digest for in-app installer verification.'
    }
    $held = [IO.File]::Open($Setup, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
    try {
        $actual = Get-StreamSha256 $held
    } finally {
        $held.Dispose()
        $held = $null
    }
    if ($actual -ne $Expected) {
        throw "Installer SHA-256 mismatch (expected $Expected, got $actual)."
    }

    if ($Kind -eq 'interactive') {
        Start-Process -FilePath $Setup | Out-Null
        exit 0
    }

    $installDir = if ($Executable) { (Split-Path -Parent $Executable).TrimEnd([char]92) } else { '' }

    if ($Kind -eq 'msi') {
        $params = @{
            FilePath     = "$env:SystemRoot\System32\msiexec.exe"
            ArgumentList = "/i `"$Setup`" /passive /norestart"
            Wait         = $true
            PassThru     = $true
        }
        $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
        if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
            $params.Verb = 'RunAs'
        }
        $proc = Start-Process @params
    } else {
        # Tauri NSIS supports /P (passive mode: unattended install with visible progress bar, auto-close on finish).
        # NSIS requires /D= to be the final unquoted parameter; it consumes the rest of the line.
        $args = if ($installDir) { "/P /UPDATE /D=$installDir" } else { "/P /UPDATE" }
        $proc = Start-Process -FilePath $Setup -ArgumentList $args -Wait -PassThru
    }

    $exitCode = $proc.ExitCode
    if ($exitCode -notin @(0, 1641, 3010)) {
        throw "Installer exited with code $exitCode."
    }

    if ($ErrorLog -and (Test-Path -LiteralPath $ErrorLog)) {
        Remove-Item -LiteralPath $ErrorLog -Force -ErrorAction SilentlyContinue
    }
    if ($Setup -and (Test-Path -LiteralPath $Setup)) {
        Remove-Item -LiteralPath $Setup -Force -ErrorAction SilentlyContinue
    }

    if ($Relaunch -eq '1' -and $Executable -and (Test-Path -LiteralPath $Executable)) {
        Start-Process -FilePath $Executable -WorkingDirectory $installDir | Out-Null
    }

    # Best-effort self-cleanup of staging helper script
    $selfPath = $MyInvocation.MyCommand.Path
    if ($selfPath -and (Test-Path -LiteralPath $selfPath)) {
        Remove-Item -LiteralPath $selfPath -Force -ErrorAction SilentlyContinue
    }
    exit 0
} catch {
    if ($held) {
        $held.Dispose()
        $held = $null
    }

    $msg = if ($_.Exception -and $_.Exception.Message) {
        $_.Exception.Message.Trim()
    } else {
        ($_ | Out-String).Trim()
    }

    if ($ErrorLog) {
        try {
            $logDir = Split-Path -Parent $ErrorLog
            if ($logDir -and -not (Test-Path -LiteralPath $logDir)) {
                New-Item -ItemType Directory -Path $logDir -Force | Out-Null
            }
            $detail = ($_ | Out-String).Trim()
            "$msg`r`n$detail" | Set-Content -LiteralPath $ErrorLog -Encoding UTF8 -Force
        } catch {}
    }

    if ($Setup -and (Test-Path -LiteralPath $Setup)) {
        Remove-Item -LiteralPath $Setup -Force -ErrorAction SilentlyContinue
    }

    if ($Relaunch -eq '1' -and $Executable -and (Test-Path -LiteralPath $Executable)) {
        try {
            $dir = Split-Path -Parent $Executable
            Start-Process -FilePath $Executable -WorkingDirectory $dir | Out-Null
        } catch {}
    }
    exit 1
}
