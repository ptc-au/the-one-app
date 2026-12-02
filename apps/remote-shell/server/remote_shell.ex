defmodule RemoteShell do
  @moduledoc """
  Remote Shell: commands and file transfers on the user's own devices, by name. The `one` on each device runs them
  (`apps/remote-shell/client/native`), as the person it runs as, and logs each there: a computer's app, and `one serve
  run` on a headless server. It's asked each as a tool of the device's own (`OneCore.Server.ask_device/3`),
  `remote-shell_<tool>`, while it's watching this server.
  """
  @behaviour OneCore.App
  alias OneCore.{Artifact, Call, Hooks, Server}

  # Downloaded blobs stay long enough for the caller to fetch their short-lived link, then are pruned on later calls.
  @download_ttl_ms 60 * 60 * 1000

  @impl true
  def icon, do: "icon.svg"

  @impl true
  def requires, do: %{"core" => ">= 0.34.174"}

  @impl true
  def tools do
    [
      %{
        name: "run",
        description:
          ~s|Run a shell command on one of your devices, as its owner, and wait for it to finish. Gives { exit, stdout, stderr }: exit 0 when it worked, and what it printed, the last 64 KB of each when longer. To leave a process running in the background after the call ends, start it detached with its output redirected (like "nohup python3 -m http.server 8123 >/tmp/http.log 2>&1 & echo $!"); stop it later with "kill <pid>". Only the call's own foreground process group (on Windows its process tree) is stopped if it times out. Every command is logged on the device it ran on. On Windows it runs in the session of the user the server runs as, so what it opens is on their screen.|,
        inputs: %{
          type: "object",
          required: ["command"],
          properties: %{
            command: %{
              type: "string",
              description:
                ~s|the command line, run by sh -c (cmd.exe /c on Windows), like "df -h" or "cd src && git status"; it reads no input|
            },
            dir: %{type: "string", description: "the folder to run it in, as an absolute path; default the home folder"},
            secrets: %{
              type: "object",
              additionalProperties: %{type: "string"},
              description:
                ~s(variables it's given, each the secret of a handle from vault_handle, by name, like {"AZURE_CLIENT_SECRET": "<handle>"}: the command sees them, you don't, and what it prints of them is <concealed>)
            },
            timeout: %{
              type: "integer",
              minimum: 1,
              maximum: 600,
              description: "seconds to wait before stopping it, 1 to 600; default 60"
            },
            device: %{
              type: "string",
              description:
                "the device to run it on, by its name; else the first of yours that answers"
            }
          }
        },
        outputs: %{
          type: "object",
          properties: %{
            exit: %{type: "integer", description: "Its exit code: 0 when it worked, -1 when it was stopped"},
            stdout: %{type: "string", description: "What it printed, its last 64 KB"},
            stderr: %{type: "string", description: "What it printed as errors, its last 64 KB"}
          },
          required: ["exit", "stdout", "stderr"]
        }
      },
      %{
        name: "copy",
        task_support: :optional,
        description:
          ~s|Copy a file or folder from one of your devices to another (like scp/rsync), of any size, keeping file modes. Give from and to as "<device>:<path>", where ~ is the user's home folder and relative paths are from home.|,
        inputs: %{
          type: "object",
          required: ["from", "to"],
          properties: %{
            from: %{
              type: "string",
              description: ~s(source as "<device>:<path>", like "MacBook:~/Desktop/shots" or "workspace:/tmp/out.png")
            },
            to: %{
              type: "string",
              description:
                ~s(destination as "<device>:<path>", like "workspace:/tmp/shots"; copying a file into an existing folder keeps its name, and copying a folder into an existing folder puts it inside unless from ends with /)
            }
          }
        },
        outputs: %{
          type: "object",
          properties: %{
            from: %{type: "string", description: "Resolved source as <device>:<path>"},
            to: %{type: "string", description: "Resolved destination as <device>:<path>"},
            kind: %{type: "string", enum: ["file", "folder"], description: "Whether a file or folder was copied"},
            files: %{type: "integer", description: "Number of files copied"},
            bytes: %{type: "integer", description: "Total bytes of the copied files"}
          },
          required: ["from", "to", "kind", "files", "bytes"]
        }
      },
      %{
        name: "download",
        read_only: true,
        description:
          ~s|Download a file from one of your devices to where you are, of any size (if path is a folder, returns it as a .tar.gz archive). The CLI writes the file to stdout (e.g. one remote-shell download --device MacBook --path ~/shot.png > shot.png); over MCP, returns a resource_link you can download.|,
        inputs: %{
          type: "object",
          required: ["path"],
          properties: %{
            path: %{
              type: "string",
              description: ~s(path on the device, like "~/Desktop/shot.png" or "/tmp/logs"; ~ expands to home)
            },
            device: %{
              type: "string",
              description:
                "the device to download from, by its name; else the first of yours that answers"
            }
          }
        },
        outputs: %{
          type: "object",
          properties: %{
            mimeType: %{type: "string", description: "The file's MIME type (application/gzip for a folder)"}
          },
          required: ["mimeType"]
        }
      },
      %{
        name: "upload",
        task_support: :optional,
        description:
          ~s|Upload a file from where you are to one of your devices, of any size. In the CLI, pass --file-from <local path>; over MCP, upload the file first with the upload tool (app: "remote-shell") and pass its upload name as file.|,
        inputs: %{
          type: "object",
          required: ["file", "path"],
          properties: %{
            file: %{
              type: "string",
              format: "upload",
              description: "the file to send, from the upload tool (or --file-from <path> in the CLI)"
            },
            path: %{
              type: "string",
              description: ~s(destination path on the device, like "~/Desktop/shot.png" or "/tmp/out.bin")
            },
            device: %{
              type: "string",
              description:
                "the device to upload to, by its name; else the first of yours that answers"
            },
            mode: %{
              type: "string",
              description: ~s(optional Unix file permissions in octal, like "0755" or "644")
            }
          }
        },
        outputs: %{
          type: "object",
          properties: %{
            device: %{type: "string", description: "The device the file was written on"},
            path: %{type: "string", description: "The resolved path written on that device"},
            bytes: %{type: "integer", description: "Bytes written"}
          },
          required: ["device", "path", "bytes"]
        }
      }
    ]
  end

  @impl true
  def call("run", %{"command" => command} = inputs, call) do
    if String.trim(command) == "", do: raise(Call.Refused, "Give a command")
    run = %{command: command, dir: inputs["dir"], timeout: Map.get(inputs, "timeout", 60), secrets: redeemed(call, Map.get(inputs, "secrets", %{}))}
    ask!(call, device(call, inputs["device"]), "run", run)
  end

  def call("copy", %{"from" => from, "to" => to}, call) do
    {from_device, from_path} = parse_spec(from)
    {to_device, to_path} = parse_spec(to)
    from_server = device(call, from_device)
    to_server = device(call, to_device)

    if from_server == to_server do
      copied = ask!(call, from_server, "copy_local", %{from: from_path, to: to_path})

      %{
        from: "#{from_server.name}:#{copied["from"]}",
        to: "#{to_server.name}:#{copied["to"]}",
        kind: copied["kind"],
        files: copied["files"],
        bytes: copied["bytes"]
      }
    else
      blob = "transfers/" <> Base.encode16(:crypto.strong_rand_bytes(16), case: :lower)

      try do
        Call.stage(call, "Uploading from #{from_server.name}")
        sent = ask!(call, from_server, "send_file", %{path: from_path, link: link(call.own, blob, :write)})

        Call.stage(call, "Downloading to #{to_server.name}")
        received = ask!(call, to_server, "receive_file", %{path: to_path, link: link(call.own, blob, :read), meta: sent})

        %{
          from: "#{from_server.name}:#{sent["path"]}",
          to: "#{to_server.name}:#{received["path"]}",
          kind: sent["kind"],
          files: sent["files"],
          bytes: sent["bytes"]
        }
      after
        Artifact.remove(call.own, blob)
      end
    end
  end

  def call("download", %{"path" => path} = inputs, call) do
    prune_downloads(call.own)
    device = device(call, inputs["device"])
    blob = "downloads/#{System.system_time(:millisecond)}-#{Base.encode16(:crypto.strong_rand_bytes(8), case: :lower)}"

    try do
      sent = ask!(call, device, "send_file", %{path: path, link: link(call.own, blob, :write)})
      mime = if sent["kind"] == "folder", do: "application/gzip", else: MIME.from_path(sent["path"])
      {:file, mime, call.own, blob}
    rescue
      error ->
        Artifact.remove(call.own, blob)
        reraise error, __STACKTRACE__
    end
  end

  def call("upload", %{"file" => upload, "path" => path} = inputs, call) do
    if String.trim(path) == "" or String.ends_with?(path, "/"),
      do: raise(Call.Refused, "Give a file path for path, not a folder ending in /.")

    bytes =
      case Artifact.size(call.own, upload) do
        {:ok, size} -> size
        :absent -> raise Call.Refused, "The uploaded file #{upload} wasn't found. Send it with the upload tool first."
      end

    device = device(call, inputs["device"])

    try do
      meta = %{"kind" => "file", "name" => Path.basename(path), "mode" => parse_mode(inputs["mode"])}
      received = ask!(call, device, "receive_file", %{path: path, link: link(call.own, upload, :read), meta: meta})
      %{device: device.name, path: received["path"], bytes: bytes}
    after
      Artifact.remove(call.own, upload)
    end
  end

  # Each handle's secret, by the variable it's given in: the Vault hands it to this app's code, once.
  defp redeemed(call, secrets) do
    for {name, handle} <- secrets, into: %{} do
      if not (name =~ ~r/^[A-Za-z_][A-Za-z0-9_]*$/),
        do: raise(Call.Refused, "A variable's name is letters, digits and _, like AZURE_CLIENT_SECRET.")

      {name, Call.tool(call, "vault", "redeem", %{"handle" => handle})["value"]}
    end
  end

  # The caller's devices with Remote Shell that are watching this server, each as `%{key, name, os}`, in the order
  # they're listed: each is asked what it is, together, and one that doesn't answer in time, as a phone, has none.
  defp devices(call) do
    Server.devices()
    |> Enum.filter(&(Hooks.whose(&1) == call.subject))
    |> Task.async_stream(&{&1, ask(&1, "about", %{})}, timeout: 5_000, on_timeout: :kill_task)
    |> Enum.flat_map(fn
      {:ok, {key, {:ok, %{"name" => name, "os" => os}}}} -> [%{key: key, name: name, os: os}]
      _ -> []
    end)
  end

  # The device called `name`, any case, or the first of the caller's that answers for none named.
  defp device(call, name) do
    devices = devices(call)
    found = if name, do: Enum.find(devices, &(String.downcase(&1.name) == String.downcase(name))), else: List.first(devices)

    found ||
      raise Call.Refused,
            if(devices == [],
              do: "None of your devices with the One App open, or `one` serving, answered.",
              else: "None of your devices that answered is called #{name}: they're #{Enum.map_join(devices, ", ", & &1.name)}."
            )
  end

  # What the device answers `tool` with, for whoever this call's actor is, which it logs.
  defp ask!(call, device, tool, arguments) do
    case ask(device.key, tool, Map.put(arguments, :by, call.actor)) do
      {:ok, %{"error" => why}} -> raise Call.Refused, why
      {:ok, result} -> result
      {:error, why} -> raise Call.Refused, "#{device.name}: #{why}"
    end
  end

  defp ask(key, tool, arguments) do
    request = JSON.encode!(%{jsonrpc: "2.0", id: 1, method: "tools/call", params: %{name: "remote-shell_" <> tool, arguments: arguments}})

    case Server.ask_device(key, request, wake: false) do
      {:ok, answer} ->
        case JSON.decode(answer) do
          {:ok, %{"result" => %{"structuredContent" => result}}} -> {:ok, result}
          {:ok, %{"result" => %{"content" => [%{"text" => why} | _]}}} -> {:error, why}
          {:ok, %{"error" => %{"message" => why}}} -> {:error, why}
          _ -> {:error, "its `one` answered what isn't a tool's result"}
        end

      :unreachable -> {:error, "its `one` isn't running, or didn't answer"}
      :stopped -> {:error, "its `one` went away before it answered, so it may or may not have done it"}
    end
  end

  defp parse_spec(spec) do
    case String.split(spec, ":", parts: 2) do
      [dev, path] ->
        dev = String.trim(dev)
        if dev == "" or String.trim(path) == "" do
          raise Call.Refused, ~s(Give "<device>:<path>", like "MacBook:~/Desktop/shot.png".)
        end
        {dev, path}

      _ ->
        raise Call.Refused, ~s(Give "<device>:<path>", like "MacBook:~/Desktop/shot.png".)
    end
  end

  defp parse_mode(nil), do: nil

  defp parse_mode(mode) do
    case Integer.parse(String.trim(mode), 8) do
      {int, ""} when int in 0..0o7777 -> int
      _ -> raise Call.Refused, ~s(mode must be octal permissions like "0755" or "644".)
    end
  end

  defp link(artifact, blob, mode) do
    artifact |> Artifact.link(blob, mode) |> JSON.encode!() |> JSON.decode!()
  end

  # Removes old temporary download blobs so they don't accumulate in the bucket.
  defp prune_downloads(own) do
    cutoff = System.system_time(:millisecond) - @download_ttl_ms

    Task.start(fn ->
      for blob <- Artifact.list(own, "downloads/") do
        with "downloads/" <> rest <- blob,
             {ts, "-" <> _} <- Integer.parse(rest),
             true <- ts < cutoff do
          Artifact.remove(own, blob)
        end
      end
    end)
  end
end
