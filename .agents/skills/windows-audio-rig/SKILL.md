---
name: windows-audio-rig
description: Use to test how the One App's calls behave as Windows' audio devices change (Default Device and Default Communication Device, a microphone unplugged, a second headset), on a throwaway Windows 11 virtual machine with virtual microphones, checked by a listener in the same Virtual Office room.
---

A Windows 11 Enterprise (90-day evaluation) virtual machine under QEMU/KVM, on the Linux machine (`workspace`/`linux`), in
`~/vm-windows-audio-rig` (override with `RIG=`; it holds the ISO, the disk, the VM's keys and a local network). Nothing in
it is anyone's: its users are `alice` and `bob` of a local network started for it. It takes 4 CPUs and 6 GB while it
runs, so stop it when you're done.

    tooling/windows-audio-rig/rig start | stop | reset [clean|ready] | snapshot <name> | ssh <powershell> | shot <png> | click <x> <y> | qmp <cmd> [json]

- `reset ready` (11 s, then `start`, 1 min) is Windows with the One App installed, signed in as `alice` and opened at
  Virtual Office on every sign-in. `reset clean` is Windows alone. A run starts from `ready`; stop it before a reset.
- `rig ssh '<PowerShell>'` runs as the built-in administrator. Over SSH there is no desktop: a program that needs one (the
  app, the Sound panel, SoundVolumeView) is run by a scheduled task with `/it` (`schtasks /create /tn x /tr … /sc once /st
  00:00 /it /f`, then `/run`). `rig shot` is what the screen shows; `rig click` clicks it (1280x800).
- The first start from nothing is `rig install` (about 25 minutes, no one at the keyboard): `Autounattend.xml` and
  `setup.ps1` are on the disc `make-disc.sh` makes, with OpenSSH, the AudioDeviceCmdlets module and SoundVolumeView.

## The microphones

QEMU gives the VM two Intel HD Audio controllers, each a speaker and a microphone (`hda-micro`), which Windows' own driver
runs, so there is no virtual-audio driver to install or sign. VB-CABLE was not used: its licence is donationware ("you are
expected to pay your license if you find it useful or if you make any professional use"; a second cable is a paid
download), and these need nothing of it. Each is a PulseAudio null sink on this machine: play a file into one and it's what
that microphone hears.

    export PULSE_SERVER=unix:$HOME/vm-windows-audio-rig/pulse/sock
    paplay -d mic1 tone440.wav          # "Microphone (2- High Definition Audio Device)": the built-in, 440 Hz in `cases`
    paplay -d mic2 tone880.wav          # "Microphone (High Definition Audio Device)": the headset, 880 Hz

Windows' side, in PowerShell (AudioDeviceCmdlets): `Get-AudioDevice -List`, `Set-AudioDevice -ID <id> -DefaultOnly` and
`-CommunicationOnly` (neither flag sets both roles), `Get-AudioDevice -Recording` and `-RecordingCommunication`. An
unplug is the endpoint disabled and an unplug's undo is it enabled, with `SoundVolumeView.exe /Disable <id>` and `/Enable`
(`C:\rig`), from a task in the desktop session: `Disable-PnpDevice` on the endpoint and `pnputil` on the controller leave
Windows' audio devices as they were (the first changes nothing the audio engine sees, the second waits for a restart).

Plugging one in while it runs: QEMU adds a USB device or a whole PCI device, and a codec can't be hot-added to one that's
there (`Bus 'hda3.0' does not support hotplugging`). `usb-audio` is real: it appears in Windows at once as `Speakers
(Audio Device)` and takes over as the default output, but QEMU's USB audio is speaker-only, so it cannot be a microphone.

    rig qmp device_add '{"driver":"usb-audio","id":"usb1","audiodev":"mic3"}'     # a speaker plugged in
    rig qmp device_del '{"id":"usb1"}'                                              # and unplugged

## A call, and the listener

The VM's app is today's released build (`app/` in the rig folder: the one `https://github.com/ptc-au/the-one-app/releases/
download/builds/windows-x86_64.json` names), `C:\rig\one.exe` with `ONE_HOME=C:\rig\home`, on the local network at
`http://localhost:38495` (the VM's own loopback forwards to the host: `netsh interface portproxy`; the network's servers
tell it to use that address). `alice` stands in Virtual Office's Meeting Room (room 1) with the VM's client:

    rig ssh '$env:ONE_HOME="C:\rig\home"; & C:\rig\one.exe virtual-office enter --room_id 1'

The call's audio is on the device that last entered, so enter from the VM. The other user listens with `listen.ts`, which
joins the room's voice as Virtual Office's page does, in headless Chromium, and reports the tones it hears:

    ONE=$PWD/target/debug/one HOST=alice bun tooling/windows-audio-rig/listen.ts ~/vm-windows-audio-rig/net bob 1 20
    JOINED
    {"heard":"tone","tones":[{"freq":879,"from":1796005528.93,"to":1796005534.13}],"samples":200}

`cases a b c d e` (2 minutes each; `ONE=` as above) does this for each case, and says what was heard, in seconds from the change, which
is when `rig ssh` was run, so a second or two before Windows has changed. Its cases are in its header: a Default Device only, b a
headset only as Default Communication Device, e the reverse, c the default changed mid-call, d the headset unplugged and plugged in.
It clicks the call's mic menu by pixel (the app's window must be in front, at the corner it opens in: a console window of the
`rigapp` task can cover it, which `rig shot` shows). Live calls need Cloudflare Realtime: the
local network's Vault has a TURN key and an SFU app made for this (named `windows-audio-rig test`, safe to delete in
Cloudflare's dashboard), and `webrtc` is installed and allowed them. A network started again needs them again.

## Starting it all

    tooling/network start ~/vm-windows-audio-rig/net        # then deploy Virtual Office (the PTC repo's app) and the Vault items
    rig reset ready && rig start && tooling/windows-audio-rig/cases a b c d e

A network that was started has the Vault items in `net/client`'s Vault (`vault list` as the network) and `virtual-office`
deployed (`ONE_SUBJECT=network one deploy --name virtual-office --files-from apps/virtual-office` from a clean checkout of
its repo). Make the VM's app known to the network again with `one sign-in approve --code <what it shows>` as `alice`, and mark
its onboarding tips seen (`one home-screen tip --name welcome --seen true`, and `get-app`, `connect-ai`, `shortcut`,
`own-server`, `vault`, `vault-unlock`).
