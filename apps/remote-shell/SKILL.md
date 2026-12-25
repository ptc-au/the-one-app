---
name: remote-shell
description: Read before running commands, starting background processes, or copying/downloading/uploading files on one of the user's own devices with remote-shell.
metadata:
  title: "Remote Shell"
  subtitle: "Run commands and copy files on your devices"
  about: "Lets your AI run commands and copy files across your own devices, from anywhere. Every command and transfer is logged on the device it ran on."
  category: Devices
---

Run a shell command on one of your own devices with `run`; give `device`, the device's name, to choose which, or it
runs on the first of yours that answers. A device answers while the One App runs on it (a computer's app keeps
running with its windows closed), or `one serve run` does on a headless server. It runs as the person the One App
runs as there, in their home folder unless `dir` says, and reads no input. Every command and transfer is logged on
the device it ran on, in `remote-shell/ran.jsonl` in its One App's folder.

A Linux or Mac device runs the command with `sh -c`. A Windows device runs it with `cmd.exe /c`, as OpenSSH's server
does, in the logged-in session of the person the One App runs as, so a window it opens is on their screen and it needs no
scheduled task: `run` waits and gives `exit`, `stdout` and `stderr` as on the others. For PowerShell, run it:
`powershell -NoProfile -Command "Get-Process"`. Paths are Windows' (`C:\Users\me\x`), and what it prints has `\r\n`.

## Background processes

To leave a process running after `run` returns (as with `ssh`), detach it and redirect its output, and print its PID
so you can stop it later:

    nohup python3 -m http.server 8123 >/tmp/http.log 2>&1 & echo $!

Stop it later with `kill <pid>`. Only the call's own foreground process group is stopped if the call times out. On
Windows, `start /b <program> >C:\Users\me\out.log 2>&1` does it (with the output redirected, as there, or the
call keeps the file open), and `taskkill /F /PID <pid>` stops one; a call that times out stops its whole process tree.

## Copying and transferring files

- `copy` copies a file or folder of any size between two devices, keeping file modes:
  `from: "<device>:<path>"`, `to: "<device>:<path>"` (like `scp`/`rsync`; `~` expands to home, relative paths are
  from home). Copying a file into an existing folder keeps its name; copying a folder into an existing folder places
  it inside unless `from` ends with `/`.
- `download` fetches a file from a device to where you are (or a folder as a `.tar.gz` archive): the CLI writes it to
  stdout (`one remote-shell download --device MacBook --path ~/shot.png > shot.png`), and MCP returns a
  `resource_link`, a link that works for a minute.
- `upload` sends a file from where you are to a device: the CLI takes `--file-from <local path>`, and MCP takes a
  `file` name from the `upload` tool (`app: "remote-shell"`).

Every device of yours with the One App on a computer has Remote Shell, with nothing to install, and only you can use
it: a device answers only its own person.
