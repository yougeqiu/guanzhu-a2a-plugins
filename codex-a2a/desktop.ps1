# Windows PowerShell 5.1. No task data or arbitrary executable paths are accepted.
param(
  [ValidateSet('inspect','prepare','attach')][string]$Action = 'inspect',
  [int]$ExpectedServer = 0,
  [int]$ExpectedDesktop = 0,
  [ValidateRange(1,65535)][int]$Port = 8798
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$endpoint = "ws://127.0.0.1:${Port}"
$session = [Diagnostics.Process]::GetCurrentProcess().SessionId
$userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$package = Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1
if (!$package) { throw 'Codex package unavailable' }
$app = Join-Path $package.InstallLocation 'app\ChatGPT.exe'
$cli = Join-Path $package.InstallLocation 'app\resources\codex.exe'
if (!(Test-Path -LiteralPath $app) -or !(Test-Path -LiteralPath $cli)) { throw 'Codex paths unavailable' }

function Get-DesktopState {
  $rows = @(& "$env:SystemRoot\System32\netstat.exe" -ano -p TCP |
    Where-Object { $_ -match ":${Port}\s" } | ForEach-Object { ,($_.Trim() -split '\s+') })
  if ($LASTEXITCODE -ne 0) { throw 'TCP inspection failed' }
  $listeners = @($rows | Where-Object { $_[1] -match ":${Port}$" -and $_[3] -eq 'LISTENING' })
  $serverId = 0
  if ($listeners.Count) {
    if ($listeners.Count -ne 1 -or $listeners[0][1] -ne "127.0.0.1:${Port}") { throw 'port-conflict' }
    $serverId = [int]$listeners[0][4]
    $owner = Get-CimInstance Win32_Process -Filter "ProcessId=$serverId"
    if ($owner.SessionId -ne $session -or $owner.ExecutablePath -ne $cli -or
        (Invoke-CimMethod -InputObject $owner -MethodName GetOwnerSid).Sid -ne $userSid -or
        $owner.CommandLine -notmatch "\bapp-server\s+--listen[= ]+`"?ws://127\.0\.0\.1:${Port}/?`"?(\s|`$)") {
      throw 'port-conflict'
    }
  }
  $processes = @(Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe' AND SessionId=$session" |
    Where-Object { $_.ExecutablePath -eq $app })
  $main = @($processes | Where-Object { $_.CommandLine -notmatch '--type=' })
  if ($main.Count -gt 1) { throw 'ambiguous-desktop' }
  $desktopId = 0
  $attached = $false
  if ($main.Count) {
    if ((Invoke-CimMethod -InputObject $main[0] -MethodName GetOwnerSid).Sid -ne $userSid) { throw 'ambiguous-desktop' }
    $desktopId = [int]$main[0].ProcessId
    $clients = @($desktopId) + @($processes | Where-Object ParentProcessId -eq $desktopId | ForEach-Object ProcessId)
    foreach ($row in $rows) {
      if ($serverId -and $row[2] -eq "127.0.0.1:${Port}" -and $row[3] -eq 'ESTABLISHED' -and
          $clients -contains [int]$row[4]) { $attached = $true }
    }
  }
  return @{server=$serverId;desktop=$desktopId;attached=$attached;executable=$cli;version=$package.Version.ToString()}
}

$state = Get-DesktopState
if ($Action -eq 'prepare' -and !$state.server) {
  $server = Start-Process -FilePath $cli -ArgumentList 'app-server','--listen',$endpoint -WindowStyle Hidden -PassThru
  $deadline = [DateTime]::UtcNow.AddSeconds(25)
  do {
    Start-Sleep -Milliseconds 400
    if ($server.HasExited) { throw 'server-exited' }
    $state = Get-DesktopState
  } until ($state.server -or [DateTime]::UtcNow -gt $deadline)
  if ($state.server -ne $server.Id) { throw 'server-start-failed' }
}
if ($Action -eq 'attach' -and !$state.attached) {
  if (!$ExpectedServer -or $state.server -ne $ExpectedServer -or $state.desktop -ne $ExpectedDesktop) {
    throw 'state-changed'
  }
  if ($state.desktop) {
    $old = Get-Process -Id $state.desktop
    if ($old.Path -ne $app -or $old.SessionId -ne $session) { throw 'state-changed' }
    if ($old.MainWindowHandle -ne 0) {
      if (!$old.CloseMainWindow()) { throw 'desktop-busy' }
      [void]$old.WaitForExit(12000)
    }
    if (!$old.HasExited) {
      # Electron can close to the tray. Never force past a visible prompt.
      $old.Refresh()
      if ($old.MainWindowHandle -ne 0) { throw 'desktop-busy' }
      $old.Kill()
      if (!$old.WaitForExit(5000)) { throw 'desktop-busy' }
    }
  }
  # The GUI must not keep the receiver's PowerShell stdout pipe open.
  $env:CODEX_APP_SERVER_WS_URL = $endpoint
  $env:CODEX_APP_SERVER_FORCE_CLI = $null
  $env:CODEX_APP_SERVER_USE_LOCAL_DAEMON = $null
  Start-Process -FilePath $app -WorkingDirectory (Split-Path -Parent $app) -WindowStyle Normal
  $deadline = [DateTime]::UtcNow.AddSeconds(60)
  $confirmed = 0
  do {
    Start-Sleep -Milliseconds 900
    $state = Get-DesktopState
    if ($state.server -ne $ExpectedServer) { throw 'state-changed' }
    if ($state.attached) { $confirmed++ } else { $confirmed = 0 }
  } until ($confirmed -ge 2 -or [DateTime]::UtcNow -gt $deadline)
  if ($confirmed -lt 2) { throw 'desktop-timeout' }
}
$state | ConvertTo-Json -Compress
