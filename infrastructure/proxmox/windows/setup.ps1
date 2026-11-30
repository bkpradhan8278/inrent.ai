# INRENT Windows Server template build, inside the guest.
#
# SetupComplete.cmd registers this script as the scheduled task "INRENT-Build" (SYSTEM, at every
# boot) once Windows Setup has finished. It is a small state machine that survives reboots:
#
#   drivers  VirtIO drivers and the QEMU guest agent (virtio-win ISO), build network, RDP with
#            Network Level Authentication, firewall rules (RDP, ping), high-performance power
#            plan, Cloudbase-Init (signature checked) with INRENT's configuration
#   updates  Windows Update through the built-in Windows Update Agent API, rebooting as needed,
#            until nothing is left or the time budget (build.json "updateMinutes") is used up
#   cleanup  component store cleanup (DISM), then a reboot
#   final    removes the build hooks, logs and the build network settings, gives Administrator a
#            random password nobody knows, trims the disk and runs
#            sysprep /generalize /oobe /shutdown with Cloudbase-Init's Unattend.xml
#
# Progress: C:\ProgramData\INRENT\build-status.txt (one line, read by build-windows-template.sh
# through the guest agent) and C:\inrent-build\build.log (kept as
# C:\ProgramData\INRENT\template-build.log). A step that fails writes "FAILED: <why>" and stops;
# the VM stays on for inspection. Nothing here contains or logs a password.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Root = 'C:\inrent-build'
$Data = 'C:\ProgramData\INRENT'
$Log = Join-Path $Root 'build.log'
$StateFile = Join-Path $Root 'state.txt'
$StatusFile = Join-Path $Data 'build-status.txt'
$CbDir = 'C:\Program Files\Cloudbase Solutions\Cloudbase-Init'
New-Item -ItemType Directory -Force -Path $Data | Out-Null

function Write-Log([string]$Message) {
  $line = '[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
  Add-Content -Path $Log -Value $line
}
function Set-Status([string]$Status) {
  Set-Content -Path $StatusFile -Value $Status
  Write-Log "STATUS $Status"
}
function Get-Stage { if (Test-Path $StateFile) { (Get-Content $StateFile -Raw).Trim() } else { 'drivers' } }
function Set-Stage([string]$Stage) { Set-Content -Path $StateFile -Value $Stage; Write-Log "stage -> $Stage" }

# Runs an MSI silently; 0 and 3010 (reboot needed) are success.
function Install-Msi([string]$Path, [string]$LogName, [string[]]$Properties = @()) {
  $msiArgs = @('/i', "`"$Path`"", '/qn', '/norestart', '/l*v', "`"$(Join-Path $Root $LogName)`"") + $Properties
  $p = Start-Process -FilePath msiexec.exe -ArgumentList $msiArgs -Wait -PassThru
  if ($p.ExitCode -ne 0 -and $p.ExitCode -ne 3010) { throw "msiexec $([IO.Path]::GetFileName($Path)) exited $($p.ExitCode)" }
  Write-Log "installed $([IO.Path]::GetFileName($Path)) (exit $($p.ExitCode))"
}

# Refuses a file whose Authenticode signature is not valid or not from the expected publisher.
function Assert-Signed([string]$Path, [string]$Publisher) {
  $sig = Get-AuthenticodeSignature -FilePath $Path
  $hash = (Get-FileHash -Algorithm SHA256 -Path $Path).Hash
  $subject = if ($sig.SignerCertificate) { $sig.SignerCertificate.Subject } else { '(unsigned)' }
  Write-Log "signature $([IO.Path]::GetFileName($Path)): $($sig.Status) by $subject sha256 $hash"
  if ($sig.Status -ne 'Valid') { throw "$([IO.Path]::GetFileName($Path)): signature is $($sig.Status)" }
  if ($subject -notmatch [regex]::Escape($Publisher)) { throw "$([IO.Path]::GetFileName($Path)): signed by $subject, expected $Publisher" }
}

# The virtio-win MSIs are not Authenticode-signed (the drivers inside are: Windows itself refuses an
# unsigned kernel driver). The media come from Fedora over HTTPS and their SHA-256 is recorded in
# the template's provenance (iso.txt). A tampered or untrusted signature still stops the build;
# the signer, or its absence, is logged.
function Assert-NotTampered([string]$Path) {
  $sig = Get-AuthenticodeSignature -FilePath $Path
  $hash = (Get-FileHash -Algorithm SHA256 -Path $Path).Hash
  $subject = if ($sig.SignerCertificate) { $sig.SignerCertificate.Subject } else { '(unsigned)' }
  Write-Log "signature $([IO.Path]::GetFileName($Path)): $($sig.Status) by $subject sha256 $hash"
  if ($sig.Status -ne 'Valid' -and $sig.Status -ne 'NotSigned') { throw "$([IO.Path]::GetFileName($Path)): signature is $($sig.Status)" }
}

function Find-CdFile([string]$RelativePath) {
  foreach ($d in Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=5') {
    $p = Join-Path ($d.DeviceID + '\') $RelativePath
    if (Test-Path $p) { return $p }
  }
  return $null
}

function Wait-SetupComplete {
  # The task can start while Windows still finishes OOBE; installers must wait for it.
  $deadline = (Get-Date).AddMinutes(30)
  while ((Get-Date) -lt $deadline) {
    $state = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Setup\State' -ErrorAction SilentlyContinue).ImageState
    if ($state -eq 'IMAGE_STATE_COMPLETE') { return }
    Start-Sleep -Seconds 10
  }
  Write-Log 'Windows Setup did not report IMAGE_STATE_COMPLETE within 30 minutes; continuing'
}

function Set-BuildNetwork($cfg) {
  $deadline = (Get-Date).AddMinutes(5)
  $nic = $null
  while (-not $nic -and (Get-Date) -lt $deadline) {
    $nic = Get-NetAdapter -Physical -ErrorAction SilentlyContinue | Where-Object Status -eq 'Up' | Select-Object -First 1
    if (-not $nic) { Start-Sleep -Seconds 5 }
  }
  if (-not $nic) { throw 'no network adapter came up (VirtIO network driver missing?)' }
  if ($cfg.ip) {
    $ip, $prefix = $cfg.ip -split '/'
    Get-NetIPAddress -InterfaceIndex $nic.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue | Remove-NetIPAddress -Confirm:$false -ErrorAction SilentlyContinue
    Get-NetRoute -InterfaceIndex $nic.ifIndex -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Remove-NetRoute -Confirm:$false -ErrorAction SilentlyContinue
    New-NetIPAddress -InterfaceIndex $nic.ifIndex -IPAddress $ip -PrefixLength ([int]$prefix) -DefaultGateway $cfg.gateway | Out-Null
    Set-DnsClientServerAddress -InterfaceIndex $nic.ifIndex -ServerAddresses ($cfg.dns -split '[ ,]+' | Where-Object { $_ })
    Write-Log "build network: $($nic.Name) $($cfg.ip) via $($cfg.gateway)"
  } else {
    Write-Log "build network: $($nic.Name) DHCP"
  }
}

function Reset-Network {
  # Servers get their address from Cloudbase-Init; the template must not carry the build's.
  foreach ($nic in Get-NetAdapter -Physical -ErrorAction SilentlyContinue) {
    Get-NetRoute -InterfaceIndex $nic.ifIndex -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Remove-NetRoute -Confirm:$false -ErrorAction SilentlyContinue
    Get-NetIPAddress -InterfaceIndex $nic.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue | Remove-NetIPAddress -Confirm:$false -ErrorAction SilentlyContinue
    Set-NetIPInterface -InterfaceIndex $nic.ifIndex -Dhcp Enabled -ErrorAction SilentlyContinue
    Set-DnsClientServerAddress -InterfaceIndex $nic.ifIndex -ResetServerAddresses -ErrorAction SilentlyContinue
  }
  Write-Log 'network reset to DHCP'
}

function New-RandomPassword {
  $chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789!#%+=-_'.ToCharArray()
  $bytes = New-Object byte[] 40
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  return 'Aa1!' + (-join ($bytes | ForEach-Object { $chars[$_ % $chars.Length] }))
}

function Step-Drivers($cfg) {
  Set-Status 'installing VirtIO drivers and the QEMU guest agent'
  $gt = Find-CdFile 'virtio-win-gt-x64.msi'
  $ga = Find-CdFile 'guest-agent\qemu-ga-x86_64.msi'
  if (-not $gt -or -not $ga) { throw 'virtio-win ISO not found (virtio-win-gt-x64.msi, guest-agent\qemu-ga-x86_64.msi)' }
  Assert-NotTampered $gt
  Assert-NotTampered $ga
  Install-Msi $gt 'virtio-win-gt.log' @('ADDLOCAL=ALL')
  Install-Msi $ga 'qemu-ga.log'
  # What got installed: the agent executable and the network and disk driver catalogs, with signers in the log.
  foreach ($f in @('C:\Program Files\Qemu-ga\qemu-ga.exe', (Find-CdFile 'NetKVM\2k22\amd64\netkvm.cat'), (Find-CdFile 'vioscsi\2k22\amd64\vioscsi.cat'))) {
    if ($f -and (Test-Path $f)) { Assert-NotTampered $f }
  }
  Set-Service -Name 'QEMU-GA' -StartupType Automatic
  Start-Service -Name 'QEMU-GA' -ErrorAction SilentlyContinue
  Set-Status 'guest agent installed; configuring Windows'

  Set-BuildNetwork $cfg

  # Remote Desktop with Network Level Authentication, and its firewall rules (all profiles).
  Set-ItemProperty 'HKLM:\System\CurrentControlSet\Control\Terminal Server' -Name fDenyTSConnections -Value 0
  Set-ItemProperty 'HKLM:\System\CurrentControlSet\Control\Terminal Server\WinStations\RDP-Tcp' -Name UserAuthentication -Value 1
  Enable-NetFirewallRule -DisplayGroup 'Remote Desktop'
  Get-NetFirewallRule -DisplayGroup 'Remote Desktop' | Set-NetFirewallRule -Profile Any
  # Ping (ICMP echo), IPv4 and IPv6, every profile. INRENT's own firewall decides who reaches it.
  foreach ($r in @(@{ Name = 'INRENT-ICMPv4-Echo'; Proto = 'ICMPv4'; Type = '8' }, @{ Name = 'INRENT-ICMPv6-Echo'; Proto = 'ICMPv6'; Type = '128' })) {
    Remove-NetFirewallRule -Name $r.Name -ErrorAction SilentlyContinue
    New-NetFirewallRule -Name $r.Name -DisplayName "INRENT: allow ping ($($r.Proto) echo request)" -Direction Inbound -Protocol $r.Proto -IcmpType $r.Type -Action Allow -Profile Any | Out-Null
  }
  Write-Log 'RDP (NLA) and ping allowed'

  # High performance power plan; no hibernation file; the display never sleeps.
  powercfg.exe /setactive 8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c
  powercfg.exe /hibernate off
  powercfg.exe /change monitor-timeout-ac 0
  # No "Shutdown Event Tracker" box after a restart and no "Networks: allow your PC to be
  # discoverable?" prompt at the first logon (seen in the Screen console). Cosmetic; a failure here
  # never stops the build. (Added after the 2026-11-30 template was built: it has neither yet.)
  New-Item -Path 'HKLM:\SOFTWARE\Policies\Microsoft\Windows NT\Reliability' -Force -ErrorAction SilentlyContinue | Out-Null
  Set-ItemProperty 'HKLM:\SOFTWARE\Policies\Microsoft\Windows NT\Reliability' -Name ShutdownReasonOn -Value 0 -Type DWord -ErrorAction SilentlyContinue
  New-Item -Path 'HKLM:\SYSTEM\CurrentControlSet\Control\Network\NewNetworkWindowOff' -Force -ErrorAction SilentlyContinue | Out-Null
  # Server Manager does not open at every logon.
  Set-ItemProperty 'HKLM:\SOFTWARE\Microsoft\ServerManager' -Name DoNotOpenServerManagerAtLogon -Value 1 -ErrorAction SilentlyContinue
  # No automatic updates while the build runs (removed again before sysprep).
  New-Item -Path 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU' -Force | Out-Null
  Set-ItemProperty 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU' -Name NoAutoUpdate -Value 1
  Write-Log 'power plan high performance; Server Manager off at logon'

  Set-Status 'installing Cloudbase-Init'
  $cb = Join-Path $Root 'CloudbaseInitSetup_x64.msi'
  Assert-Signed $cb 'Cloudbase Solutions'
  if ($cfg.cloudbaseSha256 -and (Get-FileHash -Algorithm SHA256 $cb).Hash -ne $cfg.cloudbaseSha256.ToUpper()) { throw 'Cloudbase-Init MSI hash does not match build.json' }
  Install-Msi $cb 'cloudbase-init.log' @('USERNAME=Administrator', 'USERGROUPS=Administrators', 'INJECTMETADATAPASSWORD=TRUE', 'RUN_SERVICE_AS_LOCAL_SYSTEM=1')
  Copy-Item (Join-Path $Root 'cloudbase-init.conf') (Join-Path $CbDir 'conf\cloudbase-init.conf') -Force
  Copy-Item (Join-Path $Root 'cloudbase-init-unattend.conf') (Join-Path $CbDir 'conf\cloudbase-init-unattend.conf') -Force
  Copy-Item (Join-Path $Root 'Unattend.xml') (Join-Path $CbDir 'conf\Unattend.xml') -Force
  New-Item -ItemType Directory -Force -Path (Join-Path $CbDir 'LocalScripts') | Out-Null
  Copy-Item (Join-Path $Root 'LocalScripts\*.ps1') (Join-Path $CbDir 'LocalScripts') -Force
  # Not during the build: there is no cloud-init drive yet. Set to Automatic before sysprep.
  Set-Service -Name cloudbase-init -StartupType Manual
  Write-Log 'Cloudbase-Init installed and configured'

  Set-Stage $(if ($cfg.updates) { 'updates' } else { 'cleanup' })
  Restart-Computer -Force
  exit 0
}

function Step-Updates($cfg) {
  $startFile = Join-Path $Root 'updates-start.txt'
  if (-not (Test-Path $startFile)) { Set-Content $startFile (Get-Date -Format o) }
  $deadline = ([datetime](Get-Content $startFile -Raw).Trim()).AddMinutes([int]$cfg.updateMinutes)
  $roundFile = Join-Path $Root 'updates-rounds.txt'
  $round = if (Test-Path $roundFile) { [int](Get-Content $roundFile -Raw) } else { 0 }
  $summary = Join-Path $Data 'template-updates.txt'

  while ($true) {
    if ((Get-Date) -gt $deadline) {
      Write-Log "update time budget ($($cfg.updateMinutes) min) used up; remaining updates skipped"
      Add-Content $summary "Stopped: the $($cfg.updateMinutes)-minute update budget was used up; updates still pending were skipped."
      break
    }
    $round++
    Set-Content $roundFile $round
    if ($round -gt 8) { Write-Log 'eight update rounds done; stopping'; Add-Content $summary 'Stopped after eight rounds.'; break }
    Set-Status "Windows Update round $($round): searching"
    $session = New-Object -ComObject Microsoft.Update.Session
    $searcher = $session.CreateUpdateSearcher()
    $result = $null
    for ($try = 1; $try -le 6 -and -not $result; $try++) {
      try { $result = $searcher.Search("IsInstalled=0 and Type='Software' and IsHidden=0") }
      catch { Write-Log "search failed (try $try): $($_.Exception.Message)"; Start-Sleep -Seconds 30 }
    }
    if (-not $result) { Write-Log 'Windows Update search kept failing; updates skipped'; Add-Content $summary 'Windows Update search failed; updates skipped.'; break }
    $todo = New-Object -ComObject Microsoft.Update.UpdateColl
    $titles = @()
    foreach ($u in $result.Updates) {
      if ($u.Title -match 'Preview') { continue }
      if (-not $u.EulaAccepted) { $u.AcceptEula() }
      [void]$todo.Add($u)
      $titles += $u.Title
    }
    if ($todo.Count -eq 0) { Write-Log 'no updates left'; Add-Content $summary "Up to date after round $round ($(Get-Date -Format o))."; break }
    Write-Log ("round $round, $($todo.Count) updates: " + ($titles -join ' | '))
    Set-Status "Windows Update round $($round): downloading $($todo.Count) updates"
    $dl = $session.CreateUpdateDownloader(); $dl.Updates = $todo; [void]$dl.Download()
    Set-Status "Windows Update round $($round): installing $($todo.Count) updates"
    $inst = $session.CreateUpdateInstaller(); $inst.Updates = $todo
    $res = $inst.Install()
    for ($i = 0; $i -lt $todo.Count; $i++) {
      $line = "round $round result $($res.GetUpdateResult($i).ResultCode): $($todo.Item($i).Title)"
      Write-Log $line
      Add-Content $summary $line
    }
    if ($res.RebootRequired) { Write-Log 'reboot required'; Restart-Computer -Force; exit 0 }
  }
  Set-Stage 'cleanup'
}

function Step-Cleanup {
  Set-Status 'cleaning up the component store (DISM)'
  $p = Start-Process -FilePath dism.exe -ArgumentList '/Online', '/Cleanup-Image', '/StartComponentCleanup', '/ResetBase', '/Quiet', '/NoRestart' -Wait -PassThru
  Write-Log "DISM component cleanup exit $($p.ExitCode)"
  Set-Stage 'final'
  Restart-Computer -Force
  exit 0
}

function Step-Final {
  Set-Status 'preparing for sysprep'
  Remove-ItemProperty 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU' -Name NoAutoUpdate -ErrorAction SilentlyContinue
  Set-Service -Name cloudbase-init -StartupType Automatic
  # Fresh Cloudbase-Init state: every clone runs every plugin.
  Remove-Item 'HKLM:\SOFTWARE\Cloudbase Solutions\Cloudbase-Init\*' -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item (Join-Path $CbDir 'log\*') -Force -ErrorAction SilentlyContinue
  Remove-Item (Join-Path $Data 'setup-complete.txt') -Force -ErrorAction SilentlyContinue
  # The build hooks and answer-file copies.
  Unregister-ScheduledTask -TaskName 'INRENT-Build' -Confirm:$false -ErrorAction SilentlyContinue
  Remove-Item 'C:\Windows\Setup\Scripts\SetupComplete.cmd' -Force -ErrorAction SilentlyContinue
  Remove-Item 'C:\Windows\Panther\unattend.xml', 'C:\Windows\Panther\autounattend.xml', 'C:\Windows\Panther\Unattend\*' -Force -ErrorAction SilentlyContinue
  # Provenance kept in the template (no secrets).
  $os = Get-CimInstance Win32_OperatingSystem
  Set-Content (Join-Path $Data 'template.txt') @(
    "INRENT Windows template built $(Get-Date -Format o)",
    "$($os.Caption) $($os.Version) build $($os.BuildNumber)",
    "Source ISO: $(Get-Content (Join-Path $Root 'iso.txt') -ErrorAction SilentlyContinue)",
    'Cloudbase-Init, VirtIO drivers and QEMU guest agent installed by infrastructure/proxmox/build-windows-template.sh'
  )
  Copy-Item $Log (Join-Path $Data 'template-build.log') -Force
  Reset-Network
  # Administrator gets a random password that is not recorded anywhere; each server gets its own
  # from Cloudbase-Init.
  ([ADSI]'WinNT://./Administrator,user').SetPassword((New-RandomPassword))
  Write-Log 'Administrator password randomized'
  Get-ChildItem 'C:\Windows\Temp', $env:TEMP -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
  Optimize-Volume -DriveLetter C -ReTrim -ErrorAction SilentlyContinue
  & { $ErrorActionPreference = 'Continue'; wevtutil.exe el | ForEach-Object { wevtutil.exe cl "$_" 2>&1 | Out-Null } }
  Copy-Item $Log (Join-Path $Data 'template-build.log') -Force
  Set-Status 'SYSPREP'
  # Let the builder read the status, then remove the build files and generalize.
  Start-Sleep -Seconds 90
  Set-Location C:\
  Remove-Item $Root -Recurse -Force -ErrorAction SilentlyContinue
  # Sysprep's own command-line parser does not cope with a quoted path that has spaces
  # ("Malformed command line"), so the answer file is passed from a path without spaces.
  $answer = Join-Path $Data 'sysprep-unattend.xml'
  Copy-Item (Join-Path $CbDir 'conf\Unattend.xml') $answer -Force
  Start-Process -FilePath 'C:\Windows\System32\Sysprep\sysprep.exe' -ArgumentList '/generalize', '/oobe', '/shutdown', '/quiet', "/unattend:$answer" -Wait
  # Still running ten minutes later: sysprep failed (it shuts the VM down when it works).
  Start-Sleep -Seconds 600
  $err = Get-Content 'C:\Windows\System32\Sysprep\Panther\setuperr.log' -Tail 5 -ErrorAction SilentlyContinue
  Set-Content -Path $StatusFile -Value ("FAILED: sysprep did not shut down. " + ($err -join ' | '))
}

try {
  Wait-SetupComplete
  $cfg = Get-Content (Join-Path $Root 'build.json') -Raw | ConvertFrom-Json
  $stage = Get-Stage
  Write-Log "boot; stage $stage"
  if ($stage -eq 'drivers') { Step-Drivers $cfg }
  if ((Get-Stage) -eq 'updates') { Step-Updates $cfg }
  if ((Get-Stage) -eq 'cleanup') { Step-Cleanup }
  if ((Get-Stage) -eq 'final') { Step-Final }
} catch {
  $msg = $_.Exception.Message + ' at ' + $_.InvocationInfo.PositionMessage -replace '\s+', ' '
  try { Write-Log "FAILED: $msg" } catch {}
  Set-Content -Path $StatusFile -Value "FAILED: $msg"
  exit 1
}
