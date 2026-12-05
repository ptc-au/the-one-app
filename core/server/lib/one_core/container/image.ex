defmodule OneCore.Container.Image do
  @moduledoc """
  Builds an app's container images as it's deployed (`OneCore.Apps.Deploy`): each folder of its server with a
  `Dockerfile` (`server/bridge/Dockerfile`) is built with Podman, as `docker build` would build it, from that folder
  alone, and kept in the bucket as an OCI archive by its image's ID, `containers/<id>.tar`, beside what it listens on,
  `containers/<id>.json`. The app's build is given `<folder>/image.json`, saying which image is its and its port (its
  `EXPOSE`, or none for one whose program talks over its standard input and output), which is how every server, and a restore, runs the same image (`OneCore.Container`).

  An image is built once for the files it's built from: what they built is kept as `containers/built/<their hash>`,
  so a deploy of the app whose folder didn't change, from any server, builds nothing, and needs no Podman. Where the
  folder says an image was published for those same files (`published.json`, which `tooling/publish-images` writes for
  this repo's apps, as `tooling/publish-nifs` does their NIFs), that one is downloaded and checked by its SHA-256 rather
  than built, so a network whose servers have no Podman, as one with only its Cloudflare fallback, deploys it too.
  Otherwise a deploy needs a server with Podman.

  An image is among what the network's servers make again when it's missing (`Bucket.remade/0`), so backups leave it out,
  and after a restore a published one is kept again from the release (`ensure/3`) as the deploy kept it.

  An image goes once no app's live build or the build before names it (`prune/0`), as their builds do
  (`OneCore.Apps.Store.prune/1`): from the bucket, and so from the fallback's Worker, which takes the bucket's
  (`core/edge/deployer/deploy.ts`, at most 100 a Worker), and the account's registry.
  """
  require Logger
  alias OneCore.Bucket
  alias OneCore.Call.State
  alias OneCore.Apps.{Deploy, Store}

  # Where the bucket keeps what's `name` of the images, which is among what its servers make again (`Bucket.remade/0`).
  defp key(name), do: "containers/" <> name

  @doc "Where the bucket keeps the image `id`'s OCI archive."
  def archive(id), do: key("#{id}.tar")

  @doc "`files` with each of their images' `image.json`: `{:ok, files}`, or `{:error, why}`."
  def fill(files) do
    folders = for {path, _} <- files, Path.basename(path) == "Dockerfile", String.starts_with?(path, "server/"), do: Path.dirname(path)

    Enum.reduce_while(folders, {:ok, files}, fn folder, {:ok, files} ->
      own = for {path, content} <- files, String.starts_with?(path, folder <> "/"), into: %{}, do: {Path.relative_to(path, folder), content}

      try do
        {:cont, {:ok, Map.put(files, folder <> "/image.json", JSON.encode!(built(folder, inputs(own), published(own))))}}
      rescue
        e -> {:halt, {:error, "#{folder}/Dockerfile didn't build: #{Exception.message(e)}"}}
      end
    end)
  end

  @doc """
  Keeps the image `id` of the app's `folder` in the bucket if it isn't there, as after a restore, which brings back none
  of what the servers make again (`Bucket.remade/0`), where one was published for the folder's files: it's downloaded
  as a deploy does. `files` gives those, by their paths in the folder, once it's known the image is missing. An image
  built on a server isn't made again the same, so a deploy builds it.
  """
  def ensure(folder, id, files) do
    if Bucket.size(archive(id)) == :absent do
      files = files.()
      published = published(files)
      if published && published["hash"] == hash(inputs(files)), do: download(folder, published["hash"], published)
    end

    :ok
  end

  # What an image is built from, the files of its folder by their paths in it, and what was published for them.
  defp inputs(files), do: for({path, content} <- files, path not in ["image.json", "published.json"], do: {path, content})
  defp published(files), do: with(json when is_binary(json) <- files["published.json"], do: JSON.decode!(json))

  # The image built from `inputs`, as `%{"id" => id, "port" => port}`: the one kept for them, the one published for
  # them, or one built now.
  defp built(folder, inputs, published) do
    hash = hash(inputs)

    case {Bucket.read(key("built/#{hash}")), published} do
      {{:ok, json, _tag}, _} -> JSON.decode!(json)
      {:absent, %{"hash" => ^hash} = published} -> download(folder, hash, published)
      {:absent, _} -> build(folder, hash, inputs)
    end
  end

  # The image published for these files, downloaded and checked by its SHA-256, and kept as one built here is.
  defp download(folder, hash, %{"url" => url, "sha256" => sha256}) do
    State.stage(State.id(), "Downloading its image for #{folder}")
    work = Path.join(System.tmp_dir!(), "one-image-build-#{hash}")
    File.rm_rf!(work)
    File.mkdir_p!(work)
    archive = Path.join(work, "image.tar")

    try do
      Req.get!(url, into: File.stream!(archive), retry: :transient, receive_timeout: 300_000)
      found = archive |> File.stream!(1024 * 1024) |> Enum.reduce(:crypto.hash_init(:sha256), &:crypto.hash_update(&2, &1)) |> :crypto.hash_final() |> Base.encode16(case: :lower)
      if found != sha256, do: raise("the image published for #{folder} isn't the one its published.json names: its SHA-256 is #{found}")
      {id, port} = described(archive)
      kept(folder, hash, archive, id, port)
    after
      File.rm_rf(work)
    end
  end

  # An OCI archive's image ID, its config's digest, as Podman's, and the port its config EXPOSEs, or nil for none.
  defp described(archive) do
    read = fn name ->
      {:ok, [{_, data}]} = :erl_tar.extract(String.to_charlist(archive), [:memory, files: [String.to_charlist(name)]])
      JSON.decode!(data)
    end

    blob = fn "sha256:" <> digest -> read.("blobs/sha256/" <> digest) end
    %{"manifests" => [%{"digest" => manifest} | _]} = read.("index.json")
    %{"config" => %{"digest" => "sha256:" <> id = config}} = blob.(manifest)
    {id, port(Map.keys(blob.(config)["config"]["ExposedPorts"] || %{}))}
  end

  defp port([exposed]), do: exposed |> String.split("/") |> hd() |> String.to_integer()
  # Its program talks over its standard input and output alone (`OneCore.Container.open/4`).
  defp port([]), do: nil
  defp port(ports), do: raise("its Dockerfile EXPOSEs #{inspect(ports)}: it needs one port, which its program listens on, or none")

  # An image's archive kept in the bucket by its ID, which is what it is (one that's there already is the same image),
  # and as what the files with `hash` built.
  defp kept(folder, hash, archive, id, port) do
    Bucket.upload_file(archive(id), archive)
    Bucket.write(key("#{id}.json"), JSON.encode!(%{port: port}))
    image = %{"id" => id, "port" => port}
    Bucket.write(key("built/#{hash}"), JSON.encode!(image))
    Logger.info("Kept the image #{String.slice(id, 0, 12)} of #{folder}/Dockerfile")
    image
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
      do: raise("this server has no Podman to build its image with, and no image was published for these files (`tooling/publish-images`): deploy it on a server that has Podman")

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
      port = port(Map.keys(JSON.decode!(ports) || %{}))
      archive = Path.join(work, "image.tar")
      podman!(["save", "--format", "oci-archive", "--output", archive, tag], 300)
      kept(folder, hash, archive, id, port)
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

  @doc """
  Removes the bucket's images no app's live build or the build before names, as one of the network's servers does once
  a day (`OneCore.Apps.Lifecycle`), with what they were built from (`built/<hash>`), so a deploy of the same
  files builds it again. Only one that was unused at the sweep before too (`unused`): a deploy that's built
  its image names it only once it's written the app's listing, a few minutes later (`sweep/1`). Gives how many went.
  """
  def prune do
    listed = for blob <- Bucket.list(key("")), do: String.replace_prefix(blob, key(""), "")
    images = MapSet.new(for name <- listed, [id] <- [Regex.run(~r/^([0-9a-f]{64})\.tar$/, name, capture: :all_but_first)], do: id)

    built =
      for "built/" <> hash <- listed, {:ok, json, _tag} <- [Bucket.read(key("built/#{hash}"))], into: %{},
        do: {hash, JSON.decode!(json)["id"]}

    unused = with {:ok, json, _tag} <- Bucket.read(key("unused")), do: MapSet.new(JSON.decode!(json)), else: (_ -> MapSet.new())
    swept = sweep(%{images: images, built: built, in_use: in_use(), unused: unused})
    Stream.run(Task.async_stream(swept.remove, &Bucket.remove/1, max_concurrency: 16, timeout: :infinity))
    Bucket.write(key("unused"), JSON.encode!(Enum.sort(swept.unused)))
    if swept.remove != [], do: Logger.info("Removed #{length(swept.remove)} blobs of images no app uses")
    length(swept.remove)
  end

  @doc """
  What a sweep removes of the bucket's `images` (their IDs), with what `built` them (`%{hash => id}`), given those
  `in_use` and those `unused` at the sweep before: `%{remove: keys, unused: ids}`, each image unused now and then, and
  what's unused now, for the next. What built an image that's gone goes too, so it's built again.
  """
  def sweep(%{images: images, built: built, in_use: in_use, unused: unused}) do
    idle = MapSet.difference(images, in_use)
    gone = MapSet.intersection(idle, unused)

    remove =
      for(id <- Enum.sort(gone), suffix <- [".tar", ".json"], do: key("#{id}#{suffix}")) ++
        for {hash, id} <- Enum.sort(built), id in gone or not MapSet.member?(images, id), do: key("built/#{hash}")

    %{remove: remove, unused: MapSet.difference(idle, gone)}
  end

  # The images each deployed app's live build and the build before name, by their `image.json`.
  defp in_use do
    for %{app: artifact} <- Deploy.deployed(),
        about = Store.about(artifact),
        code <- [about["code"], about["before"]],
        code != nil,
        path <- Store.paths(artifact, code),
        String.starts_with?(path, "server/") and Path.basename(path) == "image.json",
        into: MapSet.new() do
      # One that can't be read stops the sweep, which would take its image for unused.
      {:ok, json} = Store.file(artifact, code, path)
      JSON.decode!(json)["id"]
    end
  end
end
