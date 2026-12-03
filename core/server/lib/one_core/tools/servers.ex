defmodule OneCore.Tools.Servers do
  @moduledoc "One Core's own tools that say which servers act for whom, and which services each runs, as `OneCore.Tools` calls them, with their definitions in `OneCore.Tools.Definitions`."
  import OneCore.Tools.Helpers
  alias OneCore.{Hooks, Apps, Server, Servers, Services}

  # A server given the network's keys puts itself on the network's list (`OneCore.Servers.joined?/2`), and an owner of
  # the network takes one off, or puts one that left back.
  @doc "Runs its tool `name` with `inputs`, as `OneCore.Tools.call/5` hands it on."
  def run("add_server", %{"key" => key}, principal, forward, _request) do
    at("network", forward)
    reaches!(principal, "network", "owner")
    with {:error, why} <- Servers.add(key), do: raise(why)
    Hooks.observe("joined", %{"server" => key, "for" => "network", "by" => Server.key()}, principal)
    Server.notify_servers(["network"])
    %{server: key, for: "network"}
  end

  # The server taken off is told too, so that it stops acting for the network at once.
  def run("remove_server", %{"key" => key}, principal, forward, _request) do
    at("network", forward)
    reaches!(principal, "network", "owner")
    acting = OneCore.Apps.servers()
    with {:error, why} <- Servers.remove(key), do: raise(why)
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
      with {:error, why} <- Services.install(artifact, service), do: raise(why)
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
      with {:error, why} <- Services.remove(artifact, service), do: raise(why)
      %{app: name, service: service, server: Server.key()}
    end)
  end

  # A service that lacks nothing runs by itself on every server that can (`OneCore.Service.lacks/0`), so nobody
  # installs or removes it there.
  defp by_itself!(artifact, service) do
    with %{services: services} <- Apps.version(artifact),
         true <- Enum.any?(services, &(&1.name == service and &1.auto)) do
      raise "#{service} runs by itself on each of your servers that can: `services` says which, and what the others lack"
    end

    :ok
  end

  # The app that something running for `who` finds by `name`, as its artifact's name.
  defp app(who, name) do
    case Apps.running(who) do
      %{^name => version} -> version.artifact
      _ -> raise "There's no app named #{name}"
    end
  end
end
