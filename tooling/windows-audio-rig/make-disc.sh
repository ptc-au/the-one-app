#!/bin/sh
# Makes the disc Windows Setup reads its answers from and setup.ps1 reads what it installs from: the answer file, the
# first-run script, the rig's public key, OpenSSH for Windows, the AudioDeviceCmdlets module and NirSoft's SoundVolumeView
# (downloaded once into <rig folder>/disc-files).
set -e
here=$(cd "$(dirname "$0")" && pwd)
dir=${1:?"usage: make-disc.sh <rig folder>"}
files=$dir/disc-files
mkdir -p "$files"
[ -f "$files/AudioDeviceCmdlets.nupkg" ] || curl -fsSL -o "$files/AudioDeviceCmdlets.nupkg" https://www.powershellgallery.com/api/v2/package/AudioDeviceCmdlets
if [ ! -f "$files/OpenSSH-Win64.zip" ]; then
  tag=$(curl -fsSL https://api.github.com/repos/PowerShell/Win32-OpenSSH/releases | jq -r '.[0].tag_name')
  curl -fsSL -o "$files/OpenSSH-Win64.zip" "https://github.com/PowerShell/Win32-OpenSSH/releases/download/$tag/OpenSSH-Win64.zip"
fi
[ -f "$files/SoundVolumeView.exe" ] || { curl -fsSL -A 'Mozilla/5.0' -o "$files/soundvolumeview.zip" https://www.nirsoft.net/utils/soundvolumeview-x64.zip && unzip -o -q -j "$files/soundvolumeview.zip" SoundVolumeView.exe -d "$files"; }
stage=$(mktemp -d)
cp "$here/Autounattend.xml" "$here/setup.ps1" "$dir/rig_key.pub" "$files/AudioDeviceCmdlets.nupkg" "$files/OpenSSH-Win64.zip" "$files/SoundVolumeView.exe" "$stage"
genisoimage -quiet -J -r -V UNATTEND -o "$dir/unattend.iso" "$stage"
rm -r "$stage"
