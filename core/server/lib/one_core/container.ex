defmodule OneCore.Container do
  @moduledoc """
  An app's container: what a service needs of a machine beyond its own code (a program in another language, system
  tools), shipped as an image. The app has a `Dockerfile` in a folder of its own (`server/bridge/Dockerfile`), whose
  image is built as the app is deployed and kept with its build (`OneCore.Container.Image`), so every server, and a
  restore, runs the same image; its `EXPOSE` is the port its program listens on, which it's also given as `PORT`.

  A service starts it with `start/2` and speaks HTTP to the address it gives, as a pod speaks to a Service's address:
  it doesn't know what runs it. It runs on demand, started by the first `start` and stopped once nobody has started
  it for five minutes, so a service that needs it up for longer, as one holding a connection to it, starts it again
  more often than that: each `start` of one that's up only says it's used, and gives its address at once.

  Where it runs is where the server that starts it is: with Podman on a network's server
  (`OneCore.Container.Podman`), and where the network's Cloudflare fallback server stands in, as a Cloudflare
  Container of its own beside the fallback's (`core/edge/fallback/apps.ts`), which `@cloudflare` reaches.
  """

  # Where the fallback server's container reaches the apps' containers: its Durable Object has Cloudflare send what's
  # asked of this address to the fallback's Worker (`core/edge/fallback/apps.ts`).
  @cloudflare "http://10.0.0.9"

  @doc """
  The container of the service's app built from the folder `path` (`"server/bridge"`) up, and its address, an
  `http://` URL with no slash at its end, to which the service adds its paths. Raises why it can't be.
  """
  def start(service, path) when is_pid(service) do
    {app, _name, version} = OneCore.Apps.Process.which(service) || raise ArgumentError, "#{inspect(service)} isn't a service's process"

    image =
      case OneCore.Apps.Store.file(app, version.code, path <> "/image.json") do
        {:ok, json} -> JSON.decode!(json)
        _ -> raise "#{app} has no image built from #{path}/Dockerfile: deploying it again builds it"
      end

    name = name(app, path)

    if Application.get_env(:one_core, :fallback, false),
      do: cloudflare(name, image),
      # Another network's server on the same machine shares its Podman.
      else: OneCore.Container.Podman.start(name <> "-" <> String.slice(OneCore.Server.key(), 0, 8), image["id"], image["port"])
  end

  # The container's name, the same for the app's folder on every server, as the network has one of each.
  defp name(app, path) do
    "one-" <> (Path.basename(app) <> "-" <> Path.basename(path)) <> "-" <> Base.encode16(binary_part(:crypto.hash(:sha256, app <> "\n" <> path), 0, 6), case: :lower)
  end

  # Starts it as a Cloudflare Container, as `core/edge/fallback/apps.ts` does for `POST /start`, and gives its address
  # there.
  defp cloudflare(name, %{"id" => id, "port" => port}) do
    case Req.post(@cloudflare <> "/start", json: %{name: name, image: image(id), port: port}, retry: false, receive_timeout: 120_000) do
      {:ok, %{status: 200}} -> "#{@cloudflare}/c/#{name}"
      {:ok, %{body: why}} -> raise "The app's container didn't start on Cloudflare: #{why}"
      {:error, error} -> raise "The app's container didn't start on Cloudflare: #{Exception.message(error)}"
    end
  end

  @doc "The image `id`'s name in the fallback's Worker, where the edge's deploy adds it (`core/edge/deploy.js`)."
  def image(id), do: "app-" <> String.slice(id, 0, 16)
end
