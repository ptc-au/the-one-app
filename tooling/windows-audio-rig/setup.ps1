# Runs once, at the first sign-in after Windows installs, from the disc Autounattend.xml came on (`make-disc.sh`). It
# gives the machine what the rig needs, all from the disc since the machine has no way out that works: OpenSSH's server
# to run commands in, the AudioDeviceCmdlets module to set audio devices, and no sleeping, locking or updating while a run
# is on. Its log is C:\setup.log.
$ErrorActionPreference = 'Continue'
Start-Transcript -Path C:\setup.log -Force
$disc = Split-Path -Parent $MyInvocation.MyCommand.Path

powercfg /change standby-timeout-ac 0; powercfg /change monitor-timeout-ac 0; powercfg /change hibernate-timeout-ac 0
powercfg /hibernate off
New-Item -Path 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\Personalization' -Force | Out-Null
Set-ItemProperty 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\Personalization' NoLockScreen 1 -Type DWord
New-Item -Path 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU' -Force | Out-Null
Set-ItemProperty 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU' NoAutoUpdate 1 -Type DWord
Set-MpPreference -DisableRealtimeMonitoring $true -ErrorAction SilentlyContinue

# OpenSSH's server (Win32-OpenSSH, as Microsoft's docs install it by hand), with key sign-in for the built-in administrator.
Copy-Item (Join-Path $disc 'OpenSSH-Win64.zip') C:\OpenSSH-Win64.zip -Force
Expand-Archive C:\OpenSSH-Win64.zip -DestinationPath 'C:\Program Files' -Force
Rename-Item 'C:\Program Files\OpenSSH-Win64' 'C:\Program Files\OpenSSH' -ErrorAction SilentlyContinue
& 'C:\Program Files\OpenSSH\install-sshd.ps1'
Set-Service sshd -StartupType Automatic
New-NetFirewallRule -Name sshd -DisplayName 'OpenSSH' -Enabled True -Direction Inbound -Protocol TCP -Action Allow -LocalPort 22 -ErrorAction SilentlyContinue | Out-Null
New-ItemProperty -Path 'HKLM:\SOFTWARE\OpenSSH' -Name DefaultShell -Value 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' -PropertyType String -Force | Out-Null
$keys = 'C:\ProgramData\ssh\administrators_authorized_keys'
New-Item -ItemType Directory -Path C:\ProgramData\ssh -Force | Out-Null
Copy-Item (Join-Path $disc 'rig_key.pub') $keys -Force
icacls $keys /inheritance:r /grant 'Administrators:F' /grant 'SYSTEM:F' | Out-Null
Start-Service sshd

# The module that sets Default Device and Default Communication Device (a NuGet package is a zip).
$module = 'C:\Program Files\WindowsPowerShell\Modules\AudioDeviceCmdlets\3.1.0.2'
New-Item -ItemType Directory -Path $module -Force | Out-Null
Copy-Item (Join-Path $disc 'AudioDeviceCmdlets.nupkg') C:\AudioDeviceCmdlets.zip -Force
Expand-Archive C:\AudioDeviceCmdlets.zip -DestinationPath $module -Force

# NirSoft's SoundVolumeView, which disables and enables an audio endpoint as the Sound panel does (`cases`).
New-Item -ItemType Directory -Path C:\rig -Force | Out-Null
Copy-Item (Join-Path $disc 'SoundVolumeView.exe') C:\rig\SoundVolumeView.exe -Force
Set-ExecutionPolicy -Scope LocalMachine RemoteSigned -Force

Set-Content C:\setup.done (Get-Date -Format o)
Stop-Transcript
