defmodule IphoneSimulator.Mac do
  @moduledoc """
  What a Mac does for iPhone Simulator, asked of it through the One App open there, whose runner of commands (Remote
  Shell's, `remote-shell_run`) runs each as its person: `@script`, in the Mac's own Python (Xcode's), with Xcode's
  `simctl` and idb (fbidb.io). The simulators are in the Mac's own device set, called `One: <name>`, with no window:
  Simulator, the app, is never opened. What each is (its name, whose it is, what it's for) is a file on the Mac,
  `~/Library/Application Support/app.theone.iphone-simulator/<network>/simulators/<udid>.json`, and when it was last
  used a file's time beside it, `used/<udid>`.

  idb's companion, from idb's own release, pinned here and checked, and its CLI, in a Python of its own made with uv,
  are installed the first time, in `~/Library/Caches/app.theone.iphone-simulator`.
  """
  alias OneCore.Devices

  @idb "1.7.8"
  @companion_sha256 "44369a2df0b62e3a1764de61bd09280999c7e9b27ea8f20bff1ea3a9db0302a2"
  # idb's CLI isn't on PyPI past 1.7.7: it's the wheel on the same release.
  @cli_sha256 "ed8557a4c54ffee53006c1fe63f070cda567949312ab24be56faf987c5a3d04b"

  # What a Mac runs, a command each call: its first argument, with the second its arguments, as base64 JSON. It
  # prints its answer as JSON, and what went wrong as its last line on stderr, exiting 1.
  @script ~S"""
  import base64, glob, hashlib, json, os, re, shutil, subprocess, sys, tempfile, time, urllib.request

  command, a = sys.argv[1], json.loads(base64.b64decode(sys.argv[2]))
  home = os.path.expanduser("~")
  folder = os.path.join(home, a["folder"])
  tools = os.path.join(home, "Library/Caches/app.theone.iphone-simulator")

  def fail(why):
      print(why.strip(), file=sys.stderr)
      sys.exit(1)

  def run(args, timeout=60):
      try:
          p = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
      except subprocess.TimeoutExpired:
          fail(f"{args[0]} {args[1] if len(args) > 1 else ''} took longer than {timeout} s")
      return p

  def simctl(args, timeout=60):
      p = run(["xcrun", "simctl"] + args, timeout)
      if p.returncode != 0:
          fail(f"simctl {args[0]}: {(p.stderr + p.stdout).strip()[-2000:]}")
      return p.stdout

  def at(name):
      path = os.path.join(folder, name)
      os.makedirs(path, exist_ok=True)
      return path

  def touch(udid):
      open(os.path.join(at("used"), udid), "a").close()
      os.utime(os.path.join(at("used"), udid))

  def download(url, sha256):
      with urllib.request.urlopen(url, timeout=300) as r:
          body = r.read()
      if hashlib.sha256(body).hexdigest() != sha256:
          fail(f"{url} isn't the file expected")
      return body

  # idb's command, with its companion, installed the first time: the companion from idb's release on GitHub, checked,
  # and idb's CLI in a Python of its own. idb starts a companion for a simulator the first time it's asked about it,
  # with no options of ours, so it's started through a script that adds one: it ends once its simulator shuts down.
  def idb():
      v = a["idb"]
      companion = os.path.join(tools, f"idb-companion-{v}", "idb_companion")
      started = os.path.join(os.path.dirname(companion), "companion")
      if not os.path.exists(companion):
          body = download(f"https://github.com/facebook/idb/releases/download/v{v}/idb-companion.macos-arm64.tar.gz", a["companion_sha256"])
          unpacking = os.path.dirname(companion) + ".unpacking"
          shutil.rmtree(unpacking, ignore_errors=True)
          os.makedirs(unpacking)
          with open(os.path.join(unpacking, "companion.tar.gz"), "wb") as f:
              f.write(body)
          if run(["tar", "-xzf", os.path.join(unpacking, "companion.tar.gz"), "-C", unpacking], 120).returncode != 0:
              fail("couldn't unpack idb's companion")
          os.remove(os.path.join(unpacking, "companion.tar.gz"))
          with open(os.path.join(unpacking, "companion"), "w") as f:
              f.write(f'#!/bin/sh\nexec "{companion}" "$@" --terminate-offline true\n')
          os.chmod(os.path.join(unpacking, "companion"), 0o755)
          os.rename(unpacking, os.path.dirname(companion))
      venv = os.path.join(tools, "venv")
      if not os.path.exists(os.path.join(venv, f"idb-{v}")):
          uv = shutil.which("uv") or next((p for p in [os.path.join(home, ".local/bin/uv"), "/opt/homebrew/bin/uv", os.path.join(home, ".cargo/bin/uv")] if os.path.exists(p)), None)
          if not uv:
              fail("This Mac has no uv, which idb is installed with: https://docs.astral.sh/uv/ installs it")
          shutil.rmtree(venv, ignore_errors=True)
          cli = f"https://github.com/facebook/idb/releases/download/v{v}/fb_idb-{v}-py3-none-any.whl#sha256={a['cli_sha256']}"
          for args in [[uv, "venv", "--quiet", "--python", "3.12", venv], [uv, "pip", "install", "--quiet", "--python", os.path.join(venv, "bin/python"), f"fb-idb @ {cli}"]]:
              p = run(args, 300)
              if p.returncode != 0:
                  fail(f"couldn't install idb: {p.stderr.strip()[-2000:]}")
          open(os.path.join(venv, f"idb-{v}"), "w").close()
      return [os.path.join(venv, "bin/idb"), "--companion-path", started], companion

  # Its screen as idb describes it: its size in pixels, and its points for each pixel; None where idb can't reach it.
  def describe(udid):
      p = run(idb()[0] + ["describe", "--json", "--udid", udid], 30)
      if p.returncode != 0:
          return None
      d = json.loads(p.stdout).get("screen_dimensions") or {}
      if not d.get("width"):
          return None
      return {"width": d["width"], "height": d["height"], "points": d["width_points"] / d["width"]}

  def devices():
      listed = json.loads(simctl(["list", "--json", "devices"], 30))["devices"]
      return {d["udid"]: d for ds in listed.values() for d in ds}

  def ours():
      states = {udid: d["state"] for udid, d in devices().items()}
      used = at("used")
      for file in sorted(glob.glob(os.path.join(at("simulators"), "*.json"))):
          s = json.load(open(file))
          u = os.path.join(used, s["udid"])
          s["simctl"] = states.get(s["udid"])
          s["last_used"] = int(os.path.getmtime(u) * 1000) if os.path.exists(u) else s["created"]
          yield s

  def shutdown(udid):
      p = run(["xcrun", "simctl", "shutdown", udid], 120)
      if p.returncode != 0 and "current state: Shutdown" not in p.stderr:
          fail(p.stderr)

  answer = None

  if command == "list":
      answer = list(ours())

  elif command == "create":
      runtimes = [r for r in json.loads(simctl(["list", "--json", "runtimes"]))["runtimes"] if r["platform"] == "iOS" and r["isAvailable"]]
      if not runtimes:
          fail("Xcode here has no iOS runtime to make one with: Xcode › Settings › Components adds one")
      runtime = max(runtimes, key=lambda r: [int(n) for n in r["version"].split(".")])
      pros = [(int(m.group(1)), t) for t in runtime["supportedDeviceTypes"] for m in [re.match(r"^iPhone (\d+) Pro$", t["name"])] if m]
      if not pros:
          fail(f"iOS {runtime['version']} here runs no iPhone Pro")
      kind = max(pros, key=lambda p: p[0])[1]
      spec = a["spec"]
      udid = simctl(["create", f"One: {spec['name']}", kind["identifier"], runtime["identifier"]]).strip()
      spec.update(udid=udid, model=kind["name"], ios=runtime["version"], created=int(time.time() * 1000))
      json.dump(spec, open(os.path.join(at("simulators"), udid + ".json"), "w"))
      answer = spec

  # Boots it and waits until it has.
  elif command == "boot":
      udid = a["udid"]
      touch(udid)
      p = run(["xcrun", "simctl", "boot", udid], 120)
      if p.returncode != 0 and "current state: Booted" not in p.stderr:
          fail(p.stderr)
      simctl(["bootstatus", udid, "-b"], 540)
      answer = True

  # Connects idb to its screen, once it has booted.
  elif command == "connect":
      udid = a["udid"]
      # idb remembers each simulator's companion and keeps asking one that's gone, as each is once its simulator shuts
      # down, rather than starting another: it's told to forget it.
      run(idb()[0] + ["disconnect", udid], 30)
      answer = describe(udid) or fail("idb couldn't reach it")

  elif command == "shutdown":
      shutdown(a["udid"])
      answer = True

  elif command == "delete":
      udid = a["udid"]
      if udid in devices():
          shutdown(udid)
          simctl(["delete", udid])
      for name in [os.path.join(at("simulators"), udid + ".json"), os.path.join(at("used"), udid)]:
          if os.path.exists(name):
              os.remove(name)
      answer = True

  # Its screen, as a PNG in its own pixels, in a file the One App sends on: too big for what a command prints.
  elif command == "screenshot":
      touch(a["udid"])
      file = os.path.join(at("shots"), a["udid"] + ".png")
      simctl(["io", a["udid"], "screenshot", "--type=png", file], 30)
      answer = file

  # Computer Use's action as idb's `ui` plays, each a list whose {"px": n} are pixels, which idb takes as points.
  elif command == "act":
      touch(a["udid"])
      screen = describe(a["udid"]) or fail("It isn't running.\n\n`start` starts it.")
      for play in a["plays"]:
          args = [str(round(x["px"] * screen["points"])) if isinstance(x, dict) else str(x) for x in play]
          p = run(idb()[0] + ["ui"] + args + ["--udid", a["udid"]], 60)
          if p.returncode != 0:
              fail(f"idb: {(p.stderr + p.stdout).strip()[-2000:]}")
      answer = True

  elif command == "open_url":
      touch(a["udid"])
      simctl(["openurl", a["udid"], a["url"]])
      answer = True

  # An app built for the simulator, its .app zipped: at `zip` on this Mac, or by its `url`.
  elif command == "install":
      touch(a["udid"])
      work = tempfile.mkdtemp(dir=at("install"))
      try:
          zip = a.get("zip") or os.path.join(work, "app.zip")
          if a.get("url"):
              with urllib.request.urlopen(a["url"], timeout=300) as r, open(zip, "wb") as f:
                  shutil.copyfileobj(r, f)
          # ditto is how a Mac unzips an app, keeping what a bundle needs (its links, its signature's attributes).
          if run(["ditto", "-x", "-k", zip, os.path.join(work, "app")], 120).returncode != 0:
              fail("couldn't unzip it: zip the .app built for the simulator")
          apps = sorted(glob.glob(os.path.join(work, "app/**/*.app"), recursive=True), key=len)
          if not apps:
              fail("There's no .app in it: zip the .app built for the simulator")
          simctl(["install", a["udid"], apps[0]], 300)
          answer = f"Installed {os.path.basename(apps[0])}"
      finally:
          shutil.rmtree(work, ignore_errors=True)
          if a.get("zip"):
              os.remove(a["zip"])

  # The running ones, each with its screen as `describe` gives it.
  elif command == "screens":
      answer = [dict(s, **d) for s in ours() if s["simctl"] == "Booted" for d in [describe(s["udid"])] if d]

  # Streams its screen as WebRTC video to the app whose SDP offer `request` has, with WebRTC's sender for a Mac, its
  # source idb's companion: the sender answers it and carries on by itself until the app goes. Gives the SDP answer.
  elif command == "stream":
      udid, request = a["udid"], a["request"]
      touch(udid)
      _, companion = idb()
      screen = describe(udid) or fail("It isn't running.\n\n`start` starts it.")
      sender = request["sender"].get("macos-aarch64") or fail("WebRTC has no sender for macos-aarch64")
      program = os.path.join(tools, "stream-" + sender["sha256"])
      if not os.path.exists(program):
          with open(program + ".part", "wb") as f:
              f.write(download(sender["url"], sender["sha256"]))
          os.chmod(program + ".part", 0o755)
          os.rename(program + ".part", program)
      file = os.path.join(at("streams"), f"{udid}-{os.getpid()}.json")
      source = {"kind": "idb", "companion": os.path.join(os.path.dirname(companion), "companion"), "udid": udid, "points": screen["points"]}
      json.dump({"offer": request["offer"], "iceServers": request["iceServers"], "log": os.path.join(folder, "stream.log"), "source": source}, open(file, "w"))
      p = run([program, file], 30)
      if p.returncode != 0:
          fail(f"Couldn't stream its screen: {p.stderr.strip()[-2000:]}")
      answer = p.stdout

  else:
      fail(f"no command {command}")

  print(json.dumps(answer))
  """

  # Shuts down each of this network's simulators on a Mac that's running and has gone unused for `@idle_hours`, as its
  # time in `used/` says, and prints the names of those it shut down and when each still running was last used, in milliseconds
  # since 1970. It's what its person's timer asks while nobody else does, so it's one command that never changes but
  # with this network's folder: what they granted (Settings → Sign In & Security → Allowed While You're Away) is that
  # very command, and a change to it asks them to grant it again.
  @idle ~S"""
  import glob, json, os, subprocess, sys, time

  folder, hours = os.path.join(os.path.expanduser("~"), sys.argv[1]), float(sys.argv[2])
  listed = json.loads(subprocess.run(["xcrun", "simctl", "list", "--json", "devices"], capture_output=True, text=True, timeout=30).stdout)["devices"]
  booted = {d["udid"] for ds in listed.values() for d in ds if d["state"] == "Booted"}
  stopped, running = [], []
  for file in glob.glob(os.path.join(folder, "simulators", "*.json")):
      s = json.load(open(file))
      if s["udid"] not in booted:
          continue
      u = os.path.join(folder, "used", s["udid"])
      used = int(os.path.getmtime(u) * 1000) if os.path.exists(u) else s["created"]
      if time.time() * 1000 - used > hours * 3600000:
          subprocess.run(["xcrun", "simctl", "shutdown", s["udid"]], capture_output=True, timeout=120)
          stopped.append(s["name"])
      else:
          running.append(used)
  print(json.dumps({"stopped": stopped, "running": running}))
  """

  @doc """
  The command that shuts down this network's simulators on a Mac that have gone unused for `hours` (`@idle`): as its
  person grants it, and as `stop_idle!/3` runs it.
  """
  def idle(hours), do: "/usr/bin/python3 - '#{folder()}' #{hours} <<'PY'\n#{@idle}PY\n"

  @doc """
  Runs `idle(hours)` on `mac`, which its person's grant lets it do with nobody asking: `%{"stopped" => [name],
  "running" => [last used]}`.
  """
  def stop_idle!(call, mac, hours) do
    case Devices.ask!(call, mac, "remote-shell", "run", %{command: idle(hours), timeout: 180}) do
      %{"exit" => 0, "stdout" => out} -> JSON.decode!(out)
      %{"stderr" => why} -> raise OneCore.Call.Refused, "#{mac.name}: #{why |> String.split("\n", trim: true) |> List.last() || "it failed"}"
    end
  end

  @doc "The caller's Macs with the One App open, as `OneCore.Devices.mine/2` gives them."
  def macs(call), do: Enum.filter(Devices.mine(call, "remote-shell"), &(&1.os == "macos"))

  @doc """
  Runs `command` of `@script` on `mac` with `arguments`, for at most `timeout` seconds, and gives what it printed,
  as JSON. What it raised is raised here, the Mac's name first.
  """
  def run!(call, mac, command, arguments \\ %{}, timeout \\ 60) do
    arguments = Map.merge(%{folder: folder(), idb: @idb, companion_sha256: @companion_sha256, cli_sha256: @cli_sha256}, arguments)
    line = "/usr/bin/python3 - #{command} #{Base.encode64(JSON.encode!(arguments))} <<'PY'\n#{@script}PY\n"

    case Devices.ask!(call, mac, "remote-shell", "run", %{command: line, timeout: timeout}) do
      %{"exit" => 0, "stdout" => out} -> JSON.decode!(out)
      %{"stderr" => why} -> raise OneCore.Call.Refused, "#{mac.name}: #{why |> String.split("\n", trim: true) |> List.last() || "it failed"}"
    end
  end

  # This network's simulators' folder on a Mac, by its address, as a Mac may be in several networks.
  defp folder do
    host = URI.parse(Application.fetch_env!(:one_core, :address)).host
    "Library/Application Support/app.theone.iphone-simulator/#{host}"
  end

end
