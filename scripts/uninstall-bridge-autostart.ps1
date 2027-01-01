$ErrorActionPreference = 'Stop'
$key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
if (Test-Path $key) {
    if ((Get-Item $key).GetValue('JlcAcpBridgeCompanion') -ne $null) {
        Remove-ItemProperty $key -Name JlcAcpBridgeCompanion
    }
}

$mutex = $null
if ([Threading.Mutex]::TryOpenExisting('Local\JlcAcpBridgeCompanion', [ref]$mutex)) {
    try {
        $event = $null
        for ($i = 0; $i -lt 20; $i++) {
            if ([Threading.EventWaitHandle]::TryOpenExisting('Local\JlcAcpBridgeCompanionStop', [ref]$event)) {
                [void]$event.Set()
                $event.Dispose()
                break
            }
            Start-Sleep -Milliseconds 100
        }
        if (!$mutex.WaitOne(10000)) { throw 'Watcher did not stop. Check logs\bridge-companion.log.' }
        $mutex.ReleaseMutex()
    } catch [Threading.AbandonedMutexException] {
        $mutex.ReleaseMutex()
    } finally { $mutex.Dispose() }
}
Write-Host 'Removed JlcAcpBridgeCompanion autostart and stopped the companion.'
