defmodule Sandbox.Wall do
  @moduledoc """
  Says on each server whether its machine can make the wall an untrusted app runs behind (`Sandbox`), a container,
  so a server that can't says what it lacks, where its owner reads the servers (`services`, Device Activity, this
  app's page in Settings), and not only when an untrusted app fails to start there. It does nothing else.
  """
  use GenServer
  @behaviour OneCore.Service

  @impl OneCore.Service
  def called, do: "Sandbox's wall"

  @impl OneCore.Service
  def needs do
    "Podman, which runs each untrusted app in a container of its own, with no network, none of the machine's files " <>
      "but what One Core hands it, and 1 GB of memory at most. The first on a server loads the app's image (about " <>
      "80 MB) from the network's bucket."
  end

  @impl OneCore.Service
  def lacks do
    if Application.get_env(:one_core, :fallback, false),
      do: "The Cloudflare fallback runs no container as a program's session yet, so untrusted apps can't run here",
      else: OneCore.Container.lacks()
  end

  @impl OneCore.Service
  def os, do: ["linux"]

  @impl GenServer
  def init(_), do: {:ok, nil}
end
