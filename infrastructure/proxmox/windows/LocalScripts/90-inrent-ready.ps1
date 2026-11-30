# INRENT: runs last among Cloudbase-Init's local scripts, after the network, the disk and the
# Administrator password are set. Writes the marker INRENT reads through the QEMU guest agent
# to show the server as ready ("Windows is finishing setup" until then).
$dir = 'C:\ProgramData\INRENT'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
Set-Content -Path (Join-Path $dir 'setup-complete.txt') -Value ("ready {0} {1}" -f (Get-Date -Format o), $env:COMPUTERNAME)
exit 0
