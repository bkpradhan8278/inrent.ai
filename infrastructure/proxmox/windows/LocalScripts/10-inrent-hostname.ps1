# INRENT: sets the Windows computer name to the server's hostname.
#
# Proxmox puts the hostname only in the cloud-init user_data ("hostname: <name>"), which
# Cloudbase-Init does not read for the computer name, so this script does. It runs twice:
#   -Specialize  from the sysprep answer file, before the specialize reboot (no extra reboot)
#   (no switch)  from Cloudbase-Init's LocalScriptsPlugin at boot: if the name is still wrong it
#                renames and exits 1003 (Cloudbase-Init reboots and runs the scripts again)
# Windows computer names are at most 15 characters (NetBIOS): longer hostnames are cut.
param([switch]$Specialize)
$ErrorActionPreference = 'Stop'

function Get-WantedName {
  $drive = Get-CimInstance Win32_LogicalDisk | Where-Object { $_.VolumeName -eq 'config-2' } | Select-Object -First 1
  if (-not $drive) { return $null }
  $file = Join-Path ($drive.DeviceID + '\') 'openstack\latest\user_data'
  if (-not (Test-Path $file)) { return $null }
  $line = Get-Content $file | Where-Object { $_ -match '^hostname:\s*(\S+)' } | Select-Object -First 1
  if (-not $line) { return $null }
  $null = $line -match '^hostname:\s*(\S+)'
  $name = ($Matches[1] -split '\.')[0] -replace '[^A-Za-z0-9-]', '-'
  if ($name.Length -gt 15) { $name = $name.Substring(0, 15) }
  $name = $name.Trim('-')
  if (-not $name -or $name -match '^[0-9]+$') { return $null }
  return $name
}

try {
  $wanted = Get-WantedName
  if (-not $wanted) { exit 0 }
  if ($env:COMPUTERNAME -ieq $wanted) { exit 0 }
  Rename-Computer -NewName $wanted -Force -WarningAction SilentlyContinue
  if ($Specialize) { exit 0 }
  exit 1003
} catch {
  Write-Output "hostname: $($_.Exception.Message)"
  exit 0
}
