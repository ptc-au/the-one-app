defmodule OneCore.Container.Bubblewrap do
  @moduledoc """
  Runs a program's container (`OneCore.Container.open/4`) where Podman can't: in the network's Cloudflare fallback
  server, itself a container, whose server runs as root in a machine of its own (`core/edge/fallback/image`). It's the
  same container Podman makes, from the same image: the image's files, unpacked from the bucket (`containers/<id>.tar`,
  an OCI archive) the first time it's needed here, read-only, beside the program's mounts, in new namespaces of every
  kind (no network but a loopback of its own), with no capabilities, a `/tmp` of its own and nothing of this server's
  environment; and in a cgroup of its own, which holds it to its memory and 4096 processes, as Podman's `--memory`
  and `--pids-limit` do.
  """

  # Where cgroups are, cgroup v2's one hierarchy.
  @cgroups "/sys/fs/cgroup"

  @doc "Runs `[program | arguments]` in a container of the image `id`, as `OneCore.Container.open/4` says."
  def open(id, [program | arguments], options) do
    with {:ok, bwrap} <- found(),
         {:ok, root} <- unpacked(id) do
      swept()
      cgroup = Path.join(@cgroups, "one-session-#{System.pid()}-" <> Base.encode16(:crypto.strong_rand_bytes(6), case: :lower))
      File.mkdir!(cgroup)
      if m = options[:memory], do: for({file, value} <- [{"memory.max", m}, {"memory.swap.max", 0}], do: File.write!(Path.join(cgroup, file), to_string(value)))
      File.write!(Path.join(cgroup, "pids.max"), "4096")

      image =
        for name <- File.ls!(root), name != "tmp", path = Path.join(root, name) do
          case File.read_link(path) do
            {:ok, target} -> ["--symlink", target, "/" <> name]
            _ -> ["--ro-bind", path, "/" <> name]
          end
        end

      mounts = Enum.flat_map(options[:mounts], fn {path, :read} -> ["--ro-bind", path, path]; {path, :write} -> ["--bind", path, path] end)
      env = Enum.flat_map(options[:env], fn {key, value} -> ["--setenv", key, value] end)

      walled =
        ~w(--unshare-all --die-with-parent --new-session --clearenv --cap-drop ALL --tmpfs /tmp --proc /proc --dev /dev) ++
          List.flatten(image) ++ mounts ++ ["--chdir", "/tmp"] ++ env ++ ["--", program | arguments]

      # The shell puts itself in the cgroup and becomes bubblewrap, so all it starts is held there; the cgroup's path is
      # in its command, where `close/1` reads it.
      script = ~S(echo $$ >"$1/cgroup.procs" && shift && exec "$@")
      unset = Enum.map(System.get_env(), fn {key, _} -> {String.to_charlist(key), false} end)
      {:ok, Port.open({:spawn_executable, "/bin/sh"}, [:binary, :stream, :exit_status, :use_stdio, :stderr_to_stdout, args: ["-c", script, "sh", cgroup, bwrap | walled], env: unset])}
    end
  rescue
    e -> {:error, "The program's container didn't start: #{Exception.message(e)}"}
  end

  @doc """
  Stops the container of a program `open/3` gave as a port, at once: everything in its cgroup is killed, which is
  removed once it's empty, at the next `open/3`.
  """
  def close(port) do
    with {:os_pid, pid} <- Port.info(port, :os_pid),
         {:ok, command} <- File.read("/proc/#{pid}/cmdline"),
         ["/bin/sh", "-c", _script, "sh", cgroup | _] <- String.split(command, <<0>>),
         do: File.write(Path.join(cgroup, "cgroup.kill"), "1")

    :ok
  end

  @doc "Why this server can't run programs' containers so, or `nil` where it can."
  def lacks do
    cond do
      System.find_executable("bwrap") == nil -> "bubblewrap isn't installed, which runs programs' containers here"
      !String.contains?(File.read(Path.join(@cgroups, "cgroup.subtree_control")) |> elem(1) |> to_string(), "memory") ->
        "This machine's cgroups can't limit memory beneath its own (`core/edge/fallback/image/entrypoint.sh` makes them so)"
      true -> nil
    end
  end

  defp found do
    case System.find_executable("bwrap") do
      nil -> {:error, "This server can't run the program's container: bubblewrap isn't installed"}
      bwrap -> {:ok, bwrap}
    end
  end

  # The image's files, unpacked once on this machine: each layer of the OCI archive in turn.
  defp unpacked(id) do
    root = Path.join(System.tmp_dir!(), "one-images/#{id}")

    if File.dir?(root) do
      {:ok, root}
    else
      # Its own folders, as two may unpack it at once; the first to finish is kept.
      work = "#{root}-#{System.unique_integer([:positive])}"
      archive = work <> ".tar"
      File.mkdir_p!(work <> "/oci")
      File.mkdir_p!(work <> "/root")

      try do
        if OneCore.Bucket.download_file(OneCore.Container.Image.archive(id), archive) == :absent,
          do: raise("The app's image #{String.slice(id, 0, 12)} isn't in the bucket: deploying the app again builds it")

        untar!(archive, work <> "/oci")
        blob = fn "sha256:" <> digest -> Path.join(work, "oci/blobs/sha256/#{digest}") end
        %{"manifests" => [%{"digest" => manifest} | _]} = JSON.decode!(File.read!(Path.join(work, "oci/index.json")))
        for %{"digest" => layer} <- JSON.decode!(File.read!(blob.(manifest)))["layers"], do: untar!(blob.(layer), work <> "/root")
        File.mkdir_p!(Path.dirname(root))

        case File.rename(work <> "/root", root) do
          :ok -> {:ok, root}
          {:error, _} -> if(File.dir?(root), do: {:ok, root}, else: raise("The app's image couldn't be unpacked"))
        end
      after
        File.rm_rf(work)
        File.rm(archive)
      end
    end
  end

  # Unpacks a tar, gzipped or not, as tar tells which.
  defp untar!(file, into) do
    with %{exit: code, stderr: why} when code != 0 <- OneCore.Command.run(["tar", "-xf", file, "-C", into], 300),
         do: raise("The app's image couldn't be unpacked: #{String.trim(why)}")
  end

  # Programs' containers a VM of this server before this one started, which it can no longer close, killed; and the
  # cgroups of those that ended removed, as the kernel removes only an empty one.
  defp swept do
    mine = "one-session-#{System.pid()}-"

    for name <- File.ls!(@cgroups), String.starts_with?(name, "one-session-"), cgroup = Path.join(@cgroups, name) do
      if !String.starts_with?(name, mine), do: File.write(Path.join(cgroup, "cgroup.kill"), "1")
      File.rmdir(cgroup)
    end
  end
end
