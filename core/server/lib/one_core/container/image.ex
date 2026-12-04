defmodule OneCore.Container.Image do
  @moduledoc """
  Builds an app's container images as it's deployed (`OneCore.Apps.Deploy`): each folder of its server with a
  `Dockerfile` (`server/bridge/Dockerfile`) is built with Podman, as `docker build` would build it, from that folder
  alone, and kept in the bucket as an OCI archive by its image's ID, `containers/<id>.tar`, beside what it listens on,
  `containers/<id>.json`. The app's build is given `<folder>/image.json`, saying which image is its and its port (its
  `EXPOSE`), which is how every server, and a restore, runs the same image (`OneCore.Container`).

  An image is built once for the files it's built from: what they built is kept as `containers/built/<their hash>`,
  so a deploy of the app whose folder didn't change, from any server, builds nothing, and needs no Podman. One that
  did needs a server with Podman to deploy it.
  """
  require Logger
  alias OneCore.Bucket
  alias OneCore.Call.State

  @doc "`files` with each of their images' `image.json`: `{:ok, files}`, or `{:error, why}`."
  def fill(files) do
    folders = for {path, _} <- files, Path.basename(path) == "Dockerfile", String.starts_with?(path, "server/"), do: Path.dirname(path)

    Enum.reduce_while(folders, {:ok, files}, fn folder, {:ok, files} ->
      inputs = for {path, content} <- files, String.starts_with?(path, folder <> "/"), path != folder <> "/image.json", do: {Path.relative_to(path, folder), content}

      try do
        {:cont, {:ok, Map.put(files, folder <> "/image.json", JSON.encode!(built(folder, inputs)))}}
      rescue
        e -> {:halt, {:error, "#{folder}/Dockerfile didn't build: #{Exception.message(e)}"}}
      end
    end)
  end

  # The image built from `inputs`, as `%{"id" => id, "port" => port}`: the one kept for them, or one built now.
  defp built(folder, inputs) do
    hash = hash(inputs)

    case Bucket.read("containers/built/#{hash}") do
      {:ok, json, _tag} -> JSON.decode!(json)
      :absent -> build(folder, hash, inputs)
    end
  end

  # What the files are, by their paths and contents, as a build cache keys what it was built from.
  defp hash(inputs) do
    inputs
    |> Enum.sort()
    |> Enum.map(fn {path, content} -> [path, 0, :crypto.hash(:sha256, content)] end)
    |> then(&:crypto.hash(:sha256, &1))
    |> Base.encode16(case: :lower)
  end

  defp build(folder, hash, inputs) do
    if !System.find_executable("podman"),
      do: raise("this server has no Podman to build its image with, which every network server needs: deploy it on one that has")

    State.stage(State.id(), "Building its image from #{folder}/Dockerfile")
    # One folder for what's built from these files: a server stopped while it builds or uploads (as it is for each
    # update) leaves its folder, an image's archive of hundreds of MB in a /tmp that's often in memory, and the next
    # build of the same files starts by clearing it.
    work = Path.join(System.tmp_dir!(), "one-image-build-#{hash}")
    File.rm_rf!(work)

    try do
      for {path, content} <- inputs do
        File.mkdir_p!(Path.dirname(Path.join(work, path)))
        File.write!(Path.join(work, path), content)
      end

      tag = "localhost/one-image:#{String.slice(hash, 0, 16)}"
      podman!(["build", "--quiet", "--pull=newer", "--tag", tag, work], 900)
      [id, ports] = String.split(String.trim(podman!(["image", "inspect", "--format", "{{.Id}} {{json .Config.ExposedPorts}}", tag], 30)), " ", parts: 2)

      port =
        case Map.keys(JSON.decode!(ports) || %{}) do
          [exposed] -> exposed |> String.split("/") |> hd() |> String.to_integer()
          _ -> raise "its Dockerfile EXPOSEs #{ports}: it needs one port, which its program listens on"
        end

      archive = Path.join(work, "image.tar")
      podman!(["save", "--format", "oci-archive", "--output", archive, tag], 300)
      # Kept by its ID, which is what it is: one that's there already is the same image.
      Bucket.upload_file("containers/#{id}.tar", archive)
      Bucket.write("containers/#{id}.json", JSON.encode!(%{port: port}))
      image = %{"id" => id, "port" => port}
      Bucket.write("containers/built/#{hash}", JSON.encode!(image))
      Logger.info("Built the image #{String.slice(id, 0, 12)} from #{folder}/Dockerfile")
      image
    after
      File.rm_rf(work)
    end
  end

  defp podman!(args, timeout) do
    case OneCore.Command.run(["podman" | args], timeout) do
      %{exit: 0, stdout: out} -> out
      %{stdout: out, stderr: why} -> raise String.trim(OneCore.Command.clip(why <> "\n" <> out, 4000))
    end
  end
end
