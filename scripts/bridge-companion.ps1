$ErrorActionPreference = 'Stop'
$created = $false
$mutex = [Threading.Mutex]::new($true, 'Local\JlcAcpBridgeCompanion', [ref]$created)
if (!$created) { $mutex.Dispose(); exit 0 }

$initialPath = $env:Path
$root = Split-Path -Parent $PSScriptRoot
$bridgeDir = Join-Path $root 'packages\bridge'
$logs = Join-Path $root 'logs'
$log = Join-Path $logs 'bridge-companion.log'
$outputLog = Join-Path $logs 'bridge.log'
$child = $null
$readers = @()
$clock = [Diagnostics.Stopwatch]::StartNew()

function Write-Log($message, $file = $log) {
    try {
        $target = [IO.FileInfo]::new($file)
        if ($target.Exists -and $target.Length -gt 2MB) {
            [IO.File]::WriteAllText($file, '')
        }
        [IO.File]::AppendAllText($file, "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $message$([Environment]::NewLine)")
    } catch { Write-Warning $_ }
}

function Test-Port {
    $client = [Net.Sockets.TcpClient]::new()
    try { return $client.ConnectAsync('127.0.0.1', 49630).Wait(250) }
    catch { return $false }
    finally { $client.Dispose() }
}

function Start-Bridge {
    $node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue
    if (!$node) {
        $env:Path = @([Environment]::GetEnvironmentVariable('Path', 'Machine'),
                      [Environment]::GetEnvironmentVariable('Path', 'User'), $initialPath) -join ';'
        $node = Get-Command node.exe -CommandType Application
    }
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $node.Source
    $info.WorkingDirectory = $bridgeDir
    $info.Arguments = '--require "{0}\bridge-companion.cjs" "{1}\dist\cli.js"' -f $PSScriptRoot, $bridgeDir
    $info.EnvironmentVariables['JLC_ACP_HOST'] = '127.0.0.1'
    $info.EnvironmentVariables['JLC_ACP_PORT'] = '49630'
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardInput = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.StandardOutputEncoding = [Text.Encoding]::UTF8
    $info.StandardErrorEncoding = [Text.Encoding]::UTF8
    $script:child = [Diagnostics.Process]::Start($info)
    $script:startupDeadline = $clock.ElapsedMilliseconds + 30000
    $script:readers = foreach ($stream in $child.StandardOutput, $child.StandardError) {
        @{ Stream = $stream; Pending = $stream.ReadLineAsync() }
    }
    Write-Log "Started Bridge PID=$($child.Id)"
}

# Wait on both async reads and the uninstall event without blocking either pipe.
function Wait-WithLogs([int]$milliseconds) {
    $deadline = $clock.ElapsedMilliseconds + $milliseconds
    do {
        $handles = @($stop)
        foreach ($reader in $readers) {
            if ($reader.Pending) { $handles += ([IAsyncResult]$reader.Pending).AsyncWaitHandle }
        }
        $remaining = [Math]::Max(0, [int]($deadline - $clock.ElapsedMilliseconds))
        $index = [Threading.WaitHandle]::WaitAny($handles, $remaining)
        if ($index -eq 0) { return $true }
        foreach ($reader in $readers) {
            if ($reader.Pending.IsCompleted) {
                $line = $reader.Pending.Result
                $reader.Pending = $null
                if ($null -ne $line) {
                    Write-Log $line $outputLog
                    $reader.Pending = $reader.Stream.ReadLineAsync()
                }
            }
        }
    } while ($clock.ElapsedMilliseconds -lt $deadline)
    return $false
}

function Stop-Bridge {
    if (!$child) { return }
    if (!$child.HasExited) {
        $child.StandardInput.Close()
        if (!$child.WaitForExit(6000)) { $child.Kill(); $child.WaitForExit() }
    }
    foreach ($reader in $readers) {
        while ($reader.Pending -and $reader.Pending.Wait(100)) {
            if ($null -eq $reader.Pending.Result) { break }
            Write-Log $reader.Pending.Result $outputLog
            $reader.Pending = $reader.Stream.ReadLineAsync()
        }
    }
    Write-Log "Bridge PID=$($child.Id) exited code=$($child.ExitCode)"
    $child.Dispose()
    $script:child = $null
    $script:readers = @()
}

try {
    $stop = [Threading.EventWaitHandle]::new($false, 'ManualReset', 'Local\JlcAcpBridgeCompanionStop')
    [void][IO.Directory]::CreateDirectory($logs)
    Write-Log "Watcher started PID=$PID"
    $active = $false
    $retryAt = 0
    $busy = $false
    do {
        $poll = 2000
        if ($child -and $child.HasExited) {
            Stop-Bridge
            $retryAt = $clock.ElapsedMilliseconds + 5000
        }
        if (Get-Process -Name 'lceda-pro' -ErrorAction SilentlyContinue) {
            if (!$active) { Write-Log 'Detected lceda-pro'; $active = $true }
            if ($child -and $startupDeadline) {
                if (Test-Port) {
                    Write-Log 'Bridge listening on 127.0.0.1:49630'
                    $startupDeadline = 0
                } elseif ($clock.ElapsedMilliseconds -ge $startupDeadline) {
                    Write-Log 'Bridge startup timed out; retrying'
                    Stop-Bridge
                    $retryAt = $clock.ElapsedMilliseconds + 5000
                }
            }
            if (!$child -and $clock.ElapsedMilliseconds -ge $retryAt) {
                if (Test-Port) {
                    if (!$busy) { Write-Log 'Port 49630 in use; leaving existing listener alone' }
                    $busy = $true
                } else {
                    $busy = $false
                    try { Start-Bridge }
                    catch {
                        Write-Log "Launch failed: $_"
                        $retryAt = $clock.ElapsedMilliseconds + 5000
                    }
                }
            }
        } else {
            if ($active) {
                $active = $false
                $stopAt = $clock.ElapsedMilliseconds + 15000
                Write-Log 'lceda-pro absent; waiting 15 seconds'
            }
            if ($child) {
                $remaining = $stopAt - $clock.ElapsedMilliseconds
                if ($remaining -le 0) { Stop-Bridge }
                elseif ($remaining -lt $poll) { $poll = $remaining }
            }
        }
    } until (Wait-WithLogs $poll)
} catch {
    Write-Log "Watcher error: $_ at $($_.InvocationInfo.ScriptLineNumber)"
    throw
} finally {
    Stop-Bridge
    Write-Log 'Watcher stopped'
    if ($stop) { $stop.Dispose() }
    $mutex.ReleaseMutex()
    $mutex.Dispose()
}
