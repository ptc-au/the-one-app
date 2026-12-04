defmodule OneCore.Container do
  @moduledoc """
  An app's container: what a service needs of a machine beyond its own code (a program in another language, system
  tools), shipped as an image. The app has a `Dockerfile` in a folder of its own (`server/bridge/Dockerfile`), whose
  image is built as the app is deployed and kept with its build (`OneCore.Container.Image`), so every server, and a
  restore, runs the same image; its `EXPOSE` is the port its program listens on, which it's also given as `PORT`.

  A service starts it with `start/3` and speaks HTTP to the address it gives, as a pod speaks to a Service's address:
  it doesn't know what runs it. It runs on demand, started by the first `start` and stopped once nobody has started
  it for its idle time (five minutes unless the service says), so a service that needs it up for longer, as one
  holding a connection to it, starts it again more often than that: each `start` of one that's up only says it's
  used, and gives its address at once. A service that's done with one stops it (`stop/3`). Its disk is gone once it
  stops: what lasts goes back to the service.

  A service runs one container of a folder, or one for each of what it runs (`instance`), as a browser's service runs
  one per browser.

  A container can also be a program's, run as a session over its standard input and output, as `docker run -i` runs
  one (`open/4`): Sandbox runs an untrusted app's VM so.

  Where it runs is where the server that starts it is: with Podman on a network's server
  (`OneCore.Container.Podman`), and where the network's Cloudflare fallback server stands in, as a Cloudflare
  Container of its own beside the fallback's (`core/edge/fallback/apps.ts`), which `@cloudflare` reaches; a program's
  there runs in the fallback's own container, with bubblewrap (`OneCore.Container.Bubblewrap`), as it reads the
  server's files. A container
  the network has one of (`network`) runs there too whichever server starts it, reached through the network's edge
  (`core/edge/containers.ts`), as one that writes what only one may must be: two servers each running their own would
  each write over the other's.
  """

  # Where the fallback server's container reaches the apps' containers: its Durable Object has Cloudflare send what's
  # asked of this address to the fallback's Worker (`core/edge/fallback/apps.ts`).
  @cloudflare "http://10.0.0.9"

  @doc """
  The container of the service's app built from the folder `path` (`"server/bridge"`) up, and its address, an
  `http://` URL with no slash at its end, to which the service adds its paths. Raises why it can't be.

  - `instance`: which of the service's containers of that folder, one for each of what it runs; one alone if none.
  - `env`: what its program is given in its environment, beside `PORT`, as it starts.
  - `memory`: the most it may use, in bytes; 1 GiB unless it's said.
  - `idle`: how long it may go without a `start` before it's stopped, in ms; five minutes unless it's said.
  - `network`: `true` for the one the network has, whichever server starts it, on Cloudflare; its address is good for
    15 minutes, so the service asks for it again (`start/3`, `address/3`) at least as often.
  """
  def start(service, path, options \\ []) when is_pid(service) do
    {app, image} = image(service, path)
    ensure(service, path, image["id"])
    options = Keyword.merge([env: %{}, memory: 1024 * 1024 * 1024, idle: :timer.minutes(5)], options)
    name = name(app, path, options[:instance])
    start = %{name: name, image: image(image["id"]), port: image["port"], env: options[:env], memory: options[:memory], idle: options[:idle]}

    cond do
      options[:network] -> edge("/start", start) && edge(name)
      OneCore.Server.fallback?() -> cloudflare("/start", start) && "#{@cloudflare}/c/#{name}"
      true -> OneCore.Container.Podman.start(podman(name), image["id"], image["port"], options)
    end
  end

  @doc "Stops the container `start/3` started with the same `path` and `instance` now, if it runs."
  def stop(service, path, options \\ []) when is_pid(service) do
    {app, _image} = image(service, path)
    name = name(app, path, options[:instance])

    cond do
      options[:network] -> edge("/stop", %{name: name}) && :ok
      OneCore.Server.fallback?() -> cloudflare("/stop", %{name: name}) && :ok
      true -> OneCore.Container.Podman.stop(podman(name))
    end
  end

  @doc """
  The address of the container `start/3` started with the same `path` and `instance`, if it's up, which counts as its
  being used, as a `start` does; else `nil`, and it's not started.
  """
  def address(service, path, options \\ []) when is_pid(service) do
    {app, _image} = image(service, path)
    name = name(app, path, options[:instance])

    cond do
      options[:network] -> if(edge("/running", %{name: name})["running"], do: edge(name))
      OneCore.Server.fallback?() -> if(cloudflare("/running", %{name: name})["running"], do: "#{@cloudflare}/c/#{name}")
      true -> OneCore.Container.Podman.address(podman(name))
    end
  end

  @doc """
  Runs `command`, a program in the image of the app `app` (its module) built from the folder `path` up and its
  arguments, in a container of its own, with its standard input and output as a port the calling process owns, in
  stream mode, its standard error in its output: `{:ok, port}`, or `{:error, why}`. The container is the program's:
  it goes once the program ends, or `close/1` stops it. It has no network but a loopback of its own, none of this
  machine's files but its `mounts`, and nothing of this server's environment.

  - `mounts`: paths of this machine it may use, each where it is here, as `{path, :read}` or `{path, :write}`.
  - `env`: its environment, by name.
  - `memory`: the most it may use, in bytes, or `nil` for no limit but the machine's.
  """
  def open(app, path, command, options \\ []) do
    options = Keyword.merge([mounts: [], env: %{}, memory: nil], options)

    id = with json when is_binary(json) <- OneCore.Apps.Version.own(app, path <> "/image.json"), do: JSON.decode!(json)["id"]
    if id, do: OneCore.Container.Image.ensure(path, id, fn -> OneCore.Apps.Version.own_folder(app, path) end)

    cond do
      id == nil -> {:error, "The app has no image built from #{path}/Dockerfile: deploying it again builds it"}
      OneCore.Server.fallback?() -> OneCore.Container.Bubblewrap.open(id, command, options)
      true -> OneCore.Container.Podman.open(id, command, options)
    end
  end

  @doc "Stops the container of a program `open/4` gave as a port, at once."
  def close(port), do: if(OneCore.Server.fallback?(), do: OneCore.Container.Bubblewrap.close(port), else: OneCore.Container.Podman.close(port))

  @doc """
  Why this server can't run apps' containers, or `nil` where it can: a service's `lacks/0` for a container's, or with
  `:program`, for a program's (`open/4`).
  """
  def lacks(kind \\ :service) do
    cond do
      OneCore.Server.fallback?() and kind == :program -> OneCore.Container.Bubblewrap.lacks()
      OneCore.Server.fallback?() -> nil
      !System.find_executable("podman") -> "Podman isn't installed, which runs the app's containers"
      true -> nil
    end
  end

  defp image(service, path) do
    {app, _name, version} = OneCore.Apps.Process.which(service) || raise ArgumentError, "#{inspect(service)} isn't a service's process"

    case OneCore.Apps.Store.file(app, version.code, path <> "/image.json") do
      {:ok, json} -> {app, JSON.decode!(json)}
      _ -> raise "#{app} has no image built from #{path}/Dockerfile: deploying it again builds it"
    end
  end

  # The service's image in the bucket, where it's gone from, as after a restore (`OneCore.Container.Image.ensure/3`).
  defp ensure(service, path, id) do
    {app, _name, version} = OneCore.Apps.Process.which(service)

    OneCore.Container.Image.ensure(path, id, fn ->
      paths = for file <- OneCore.Apps.Store.paths(app, version.code), String.starts_with?(file, path <> "/"), do: file
      texts = OneCore.Apps.Store.read_all(for file <- paths, do: {app, version.code, file})
      for {file, {:ok, text}} <- Enum.zip(paths, texts), into: %{}, do: {Path.relative_to(file, path), text}
    end)
  end

  # The container's name, the same for the app's folder (and instance) on every server, as the network has one of each.
  defp name(app, path, instance) do
    hash = :crypto.hash(:sha256, Enum.join([app, path | List.wrap(instance)], "\n"))
    "one-" <> Path.basename(app) <> "-" <> Path.basename(path) <> "-" <> Base.encode16(binary_part(hash, 0, 6), case: :lower)
  end

  # Another network's server on the same machine shares its Podman.
  defp podman(name), do: name <> "-" <> String.slice(OneCore.Server.key(), 0, 8)

  # Asks the fallback's Worker of the apps' containers on Cloudflare, as `core/edge/fallback/apps.ts` answers.
  defp cloudflare(path, body) do
    case Req.post(@cloudflare <> path, json: body, retry: false, receive_timeout: 120_000) do
      {:ok, %{status: 200, body: body}} -> body
      {:ok, %{body: why}} -> raise "The app's container didn't #{String.trim_leading(path, "/")} on Cloudflare: #{inspect(why)}"
      {:error, error} -> raise "The app's container didn't #{String.trim_leading(path, "/")} on Cloudflare: #{Exception.message(error)}"
    end
  end

  # Asks the network's edge of its containers on Cloudflare, as `core/edge/containers.ts` answers.
  defp edge(path, body) do
    body = JSON.encode!(body)
    request = [method: :post, url: address() <> "/containers" <> path, body: body, headers: [{"content-type", "application/json"}], retry: false, receive_timeout: 120_000]

    case OneCore.Edge.ask!(request, "/containers" <> path) do
      %{status: 200, body: body} -> body
      %{status: status, body: why} -> raise "The network's container didn't #{String.trim_leading(path, "/")} on Cloudflare: #{status} #{inspect(why)}"
    end
  end

  # The address of the network's container `name`, presigned by this server for the edge.
  defp edge(name), do: address() <> OneCore.Edge.presigned("/containers", "/c/#{name}")

  defp address, do: Application.get_env(:one_core, :address) || raise("The network has no address, where its containers are reached")

  @doc "The image `id`'s name in the fallback's Worker, where the edge's deploy adds it (`core/edge/deploy.js`)."
  def image(id), do: "app-" <> String.slice(id, 0, 16)
end
