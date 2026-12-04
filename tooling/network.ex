defmodule Mix.Tasks.Network do
  @shortdoc "Starts a network's server on this machine, in a folder"
  @moduledoc """
  Starts a server of a network kept in a folder on this machine, to build or test with:

      mix network <folder>

  The folder's `bucket` is the network's bucket, `server` is the server's home, and `client` is a client's home, told
  where its servers are. `only-server` is a client that asks that one server and no other. Starting it again in the
  same folder carries on with what's there.

      mix network <folder> <server>

  starts another server of that network, whose home is the folder's `<server>`. It doesn't start until whoever
  it's for has let it in, and says how.

      mix network <folder> <server> --subject users/alice

  starts a server that is that user's, or that group's, and acts for them alone. Without it a server is the
  network's, and acts for everyone in it.

      mix network <folder> <server> --name <name>

  calls the server that name, where it would otherwise be called what its machine is: a server says so to the
  others, and apps name a machine by it. Two servers on one machine each need one.

      mix network <folder> --address <address>

  starts a server of a network that has an edge (`edge/`). Its bucket is the one at `BUCKET`, signed with the keys
  in its environment, as a deployed server's, and it and its client reach each other through the relay there when
  they can't directly.

      mix network <folder> --owner <name>

  makes the user of that name the network's first owner, which a network gets once (`OneCore.User`), and where
  people sign in, says where they join. Before it has one, every app of this repo is deployed for the network, as
  their author publishes them, and runs for everyone in it. After that, an app changed here is deployed into it as any
  is (`one deploy`).

      mix network <folder> --development

  starts a server of a network being built: nobody signs in, a request says which user it's from, and where no
  app decides who may do what, everything is let through (`OneCore.User`, `OneCore.Hooks`). No network anyone
  relies on is started with it.

      mix network <folder> --reloader <node>

  has the server ask the code reloader running as that node, by its short name, before it answers a client's request,
  which loads what changed in this checkout into it (`tooling/code_reloader.exs`).

  Run by `one serve run`, which says so in `ONE_SERVER_STATUS`, it's told what it is and its start's reads on its
  input, as a release is (`OneCore.Release.listen/0`).

  `tooling/network`, at the root, starts a whole network with this, each server run by `one serve run`.
  """
  use Mix.Task
  require Logger
  alias OneCore.{Folder, Server, Servers, User}
  alias OneCore.Apps.Deploy

  @root Path.expand("..", __DIR__)

  @impl true
  def run(args) do
    case OptionParser.parse!(args,
           strict: [
             address: :string,
             development: :boolean,
             subject: :string,
             owner: :string,
             name: :string,
             reloader: :string
           ]
         ) do
      {options, [folder | server]} when length(server) <= 1 ->
        start(Path.expand(folder), List.first(server, "server"), options)

      _ ->
        Mix.raise("mix network <folder> starts a network's server in that folder")
    end
  end

  # Deploys each of this repo's apps for the network from its folder, as `one deploy --files-from` sends it. They're deployed side by side, as people deploy apps to a
  # network, since one at a time took 21 s of a network's start. A network started here runs on this machine alone, so
  # an app's `server/checksums.json` names only the builds of its NIFs and programs for this kind of machine, and the
  # others (37 of a network's 93 MB in its bucket) are neither downloaded nor kept.
  # An app is deployed once the apps it requires are, so they go in waves, each deploying what the waves before
  # let it, as a topological sort's levels do.
  defp publish, do: publish(Path.wildcard(Path.join(@root, "apps/*")), nil)

  defp publish(folders, last) do
    waiting =
      folders
      |> Task.async_stream(&{&1, publish(&1)}, max_concurrency: System.schedulers_online(), timeout: :infinity, ordered: false)
      |> Enum.flat_map(fn
        {:ok, {folder, {:requires, why}}} -> [{folder, why}]
        _ -> []
      end)

    cond do
      waiting == [] -> :ok
      length(waiting) == last -> for {folder, why} <- waiting, do: Logger.error("#{Path.basename(folder)} wasn't deployed for the network: #{why}")
      true -> publish(Enum.map(waiting, &elem(&1, 0)), length(waiting))
    end
  end

  defp publish(folder) do
    name = Path.basename(folder)

    with {:ok, paths} <- Folder.files(folder) do
      files = Map.new(paths, &{&1, File.read!(Path.join(folder, &1))})

      files =
        if sums = files["server/checksums.json"],
          do: %{files | "server/checksums.json" => built_here(sums)},
          else: files

      case Deploy.deploy("network", name, files, nil, true) do
        {:ok, _number, _warnings} -> Logger.info("#{name} is deployed for the network")
        {:error, why, %{missing: _}} -> {:requires, why}
        {:error, why} -> Logger.error("#{name} wasn't deployed for the network: #{why}")
      end
    end
  end

  @doc false
  # An app's `server/checksums.json` as a network on this machine alone needs it, here and in the code reloader.
  def built_here(sums) do
    kind = OneCore.Builds.target()
    sums |> JSON.decode!() |> Map.filter(fn {path, _build} -> Path.basename(path, ".so") == kind end) |> JSON.encode!()
  end

  defp start(folder, server, options) do
    address = options[:address]
    bucket = if address, do: {OneCore.Bucket.S3, address}, else: {OneCore.Bucket.Folder, Path.join(folder, "bucket")}
    Application.put_env(:one_core, :bucket, bucket)
    Application.put_env(:one_core, :address, address)
    Application.put_env(:one_core, :development, options[:development] == true)
    Application.put_env(:one_core, :owner, options[:subject] || "network")
    Application.put_env(:one_core, :home, Path.join(folder, server))
    Application.put_env(:one_core, :name, options[:name])
    Application.put_env(:one_core, :ui, Path.join(@root, "core/ui/dist"))
    Mix.Task.run("app.config")

    # Where a request to an outside service goes instead, in a network that runs its emulators (`tooling/emulate`).
    if file = System.get_env("ONE_OUTSIDE") do
      %{"rewrite" => rewrite} = file |> File.read!() |> JSON.decode!()
      Req.default_options(plugins: [&Network.Outside.attach(&1, rewrite)])
      # The Vault's edge makes its requests itself, and is told where they go too (`apps/vault/edge/secrets.ts`).
      Application.put_env(:one_core, :outside, rewrite)
    end

    # Run by `one serve run`, as `tooling/network` runs it and a machine's system runs an installed server: it's told what
    # it is, and its start's reads, on its input, and says on its output when it's running (`OneCore.Release`).
    if status = System.get_env("ONE_SERVER_STATUS") do
      Application.put_env(:one_core, :status, JSON.decode!(status))
      Application.put_env(:one_core, :device, System.get_env("ONE_DEVICE"))
      OneCore.Release.listen()
    end

    case Application.ensure_all_started(:one_core) do
      {:ok, _started} ->
        :ok

      {:error, {:one_core, {{:not_joined, key}, _start}}} ->
        Mix.raise("""
        This server isn't on the network's list. A server given the network's keys, as this one is, puts itself on it as it
        first starts, so it was taken off. An owner of the network puts it back from a client, and then it's started
        again:

            one add_server --key #{key}
        """)
    end

    # Running is what the network's edge is told and sends it calls for (`OneCore.Server.up?/0`): said before that, a
    # client's first call through the edge on a restart was told no server was on. And a server that isn't up takes no
    # database's lease, which making the first owner asks Permissions' and Sign-In's for.
    Server.await_up()

    if owner = options[:owner] do
      if User.first_owner() == nil and Servers.here?("network"), do: publish()

      case OneCore.Apps.Lifecycle.make_first_owner("users/" <> owner) do
        :ok -> Mix.shell().info("users/#{owner} is the network's first owner.")
        {:error, why} -> Mix.shell().error("users/#{owner}, the network's first owner: #{why}")
      end
    end

    # A client of a network with an address asks there which servers to reach, and gets its token by signing in
    # (`tooling/network` signs a network being built's in as its first owner). Without an address, a client is told
    # here where the servers acting for the network are.
    client = Path.join(folder, "client")
    File.mkdir_p!(client)

    cond do
      not Servers.here?("network") ->
        :ok

      address ->
        File.write(Path.join(client, "network"), JSON.encode!(%{address: address}), [:exclusive])

      true ->
        addresses = for key <- Servers.listed(), {:ok, address} <- [Servers.address(key)], do: address
        File.write!(Path.join(client, "servers"), "[#{Enum.join(addresses, ",")}]")
    end

    # A client that asks this server and no other, to test with.
    only = Path.join(folder, "only-" <> server)
    File.mkdir_p!(only)
    {:ok, reached} = Servers.address(Server.key())
    File.write!(Path.join(only, "servers"), "[#{reached}]")

    if reloader = options[:reloader] do
      [_name, host] = String.split(Atom.to_string(node()), "@")
      reloader = String.to_atom("#{reloader}@#{host}")
      Application.put_env(:one_core, :reloader, {:erpc, :call, [reloader, CodeReloader, :reload, [node()], :infinity]})
      :ok = :erpc.call(reloader, CodeReloader, :serving, [node()], :infinity)
    end

    # Said once it's reached by its key, through the network's relay, which the first server runs once it's up.
    Server.online(:timer.seconds(30))
    Mix.shell().info("A server is running in #{folder}: #{Server.key()}. Its client: ONE_HOME=#{client}")
    System.no_halt(true)
  end
end

defmodule Network.Outside do
  @moduledoc """
  A Req plugin that sends a request to an outside service's address (`https://gmail.googleapis.com/`) to its
  emulator's (`http://127.0.0.1:4001/`) instead, as `tooling/emulate/start.ts` says in the network's `outside.json`:
  the address that starts the request's URL for longest is the one. It's the one place a request leaves, whichever app
  makes it (`OneCore.Call.fetch`, `Vault.Fetch`), and comes after any check of where an app may send one.
  """
  def attach(request, rewrite) do
    Req.Request.prepend_request_steps(request, outside: &send_to(&1, rewrite))
  end

  defp send_to(request, rewrite) do
    url = to_string(request.url)

    case rewrite
         |> Enum.filter(fn {from, _to} -> String.starts_with?(url, from) end)
         |> Enum.max_by(fn {from, _} -> byte_size(from) end, fn -> nil end) do
      {from, to} -> %{request | url: URI.parse(to <> String.replace_prefix(url, from, ""))}
      nil -> request
    end
  end
end
