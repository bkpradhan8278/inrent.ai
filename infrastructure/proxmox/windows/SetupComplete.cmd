@echo off
rem INRENT template build: Windows runs this as SYSTEM once Setup has finished (copied here by
rem autounattend.xml). It registers setup.ps1 to run at every boot until the build is done and starts
rem it now. setup.ps1 removes this file and the task before sysprep, so no server ever runs them.
schtasks /create /tn "INRENT-Build" /ru SYSTEM /sc onstart /rl highest /f /tr "powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\inrent-build\setup.ps1" >> C:\inrent-build\setupcomplete.log 2>&1
schtasks /run /tn "INRENT-Build" >> C:\inrent-build\setupcomplete.log 2>&1
exit /b 0
