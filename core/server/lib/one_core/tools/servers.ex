defmodule OneCore.Tools.Servers do
  @moduledoc "One Core's own tools that say which servers act for whom, and which services each runs, as `OneCore.Tools` calls them, with their definitions in `OneCore.Tools.Definitions`."
  import OneCore.Tools.Helpers
  alias OneCore.{Hooks, Apps, Server, Servers, Services}

  # An owner of the network puts a server on its list, or takes one off.
  @doc "Runs its tool `name` with `inputs`, as `OneCore.Tools.call/5` hands it on."
  # Only the network's edge puts a server on its list, for an owner whose device signed this call (Sign-In's
  # `add_server`): being on it is being handed its people's keys, which a hacked server alone mustn't choose.
  def run("add_server", %{"key" => key}, {actor, _subject} = principal, forward, _request) do
    at("network", forward)
    reaches!(principal, "network", "owner")
    asked = %{ask: "add_server", who: actor, server: key}

    asked =
      case OneCore.Call.State.client() do
        %{"signed" => %{} = signed} -> Map.merge(asked, %{signed: signed, asker: actor})
        _ -> asked
      end

    address = Application.get_env(:one_core, :address) || raise "The network has no address, so no edge to add a server at."

    case OneCore.Edge.ask!([method: :post, url: address <> "/sign-in/ask", body: JSON.encode!(asked), retry: false], "/sign-in/ask") do
      %{status: 200, body: %{"error" => why}} -> raise OneCore.Call.Refused, why
      %{status: 200} -> Servers.invalidate()
      %{status: status} -> raise "The network's edge answered #{status}"
    end

    Hooks.observe("joined", %{"server" => key, "for" => "network", "by" => Server.key()}, principal)
    Server.notify_servers(["network"])
    %{server: key, for: "network"}
  end

  # The server taken off is told too, so that it stops acting for the network at once.
  def run("remove_server", %{"key" => key}, principal, forward, _request) do
    at("network", forward)
    reaches!(principal, "network", "owner")
    acting = OneCore.Apps.servers()
    with {:error, why} <- Servers.remove(key), do: raise(OneCore.Call.Refused, why)
    Server.notify(acting, ["network"])
    %{server: key, for: "network"}
  end

  def run("services", _inputs, {_actor, subject}, _pass, _request) do
    servers = OneCore.Apps.servers()
    names = Map.new(servers, &{&1, Servers.name(&1)})
    %{server: Server.key(), servers: servers, names: names, services: Services.list(subject)}
  end

  def run(
        "install_service",
        %{"app" => name, "service" => service} = inputs,
        {_, subject} = principal,
        _pass,
        _request
      ) do
    on(inputs["server"], "install_service", inputs, principal, fn ->
      reaches!(principal, owner(), "owner")
      artifact = app(subject, name)
      by_itself!(artifact, service)
      with {:error, why} <- Services.install(artifact, service), do: raise(OneCore.Call.Refused, why)
      %{app: name, service: service, server: Server.key()}
    end)
  end

  def run(
        "uninstall_service",
        %{"app" => name, "service" => service} = inputs,
        {_actor, subject} = principal,
        _pass,
        _request
      ) do
    on(inputs["server"], "uninstall_service", inputs, principal, fn ->
      reaches!(principal, owner(), "owner")
      artifact = app(subject, name)
      by_itself!(artifact, service)
      with {:error, why} <- Services.remove(artifact, service), do: raise(OneCore.Call.Refused, why)
      %{app: name, service: service, server: Server.key()}
    end)
  end

  # A service that lacks nothing runs by itself on every server that can (`OneCore.Service.lacks/0`), so nobody
  # installs or removes it there.
  defp by_itself!(artifact, service) do
    with %{services: services} <- Apps.version(artifact),
         true <- Enum.any?(services, &(&1.name == service and &1.auto)) do
      raise OneCore.Call.Refused, "#{service} runs by itself on each of your servers that can: `services` says which, and what the others lack"
    end

    :ok
  end

  # The app that something running for `who` finds by `name`, as its artifact's name.
  defp app(who, name) do
    case Apps.running(who) do
      %{^name => version} -> version.artifact
      _ -> raise OneCore.Call.Refused, "There's no app named #{name}"
    end
  end
end
