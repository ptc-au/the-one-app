defmodule Sandbox.Wall do
  @moduledoc """
  Says on each server whether its machine has the wall an untrusted app runs behind (`Sandbox`), so a server that
  doesn't says what it lacks, where its owner reads the servers (`services`, Device Activity, this app's page in
  Settings), and not only when an untrusted app fails to start there. It does nothing else.
  """
  use GenServer
  @behaviour OneCore.Service

  @impl OneCore.Service
  def called, do: "Sandbox's wall"

  @impl OneCore.Service
  def needs do
    "bubblewrap (the package bubblewrap), which can make the namespaces a sandbox needs, and the user's systemd " <>
      "(systemd-run --user), which limits its memory."
  end

  @impl OneCore.Service
  def lacks, do: linux()

  @impl OneCore.Service
  def os, do: ["linux"]

  # Where bubblewrap can't make a sandbox, as in a container whose host doesn't allow one inside it, or Ubuntu's AppArmor
  # when it isn't the distro's own bwrap, it says so when it's asked for one around a program that does nothing.
  defp linux do
    cond do
      System.find_executable("bwrap") == nil ->
        "bubblewrap isn't installed, so untrusted apps can't run here"

      System.find_executable("systemd-run") == nil ->
        "systemd-run isn't installed (it's in systemd), so untrusted apps can't run here"

      true ->
        wall = ["systemd-run" | Sandbox.scope(64 * 1024 * 1024)] ++ ["bwrap", "--unshare-all", "--ro-bind", "/", "/", "--", "true"]

        case OneCore.Command.run(wall, 30) do
          %{exit: 0} -> nil
          %{stderr: stderr} -> "bubblewrap or the user's systemd can't make a sandbox on this machine: #{stderr |> String.trim() |> String.split("\n") |> List.last()}"
        end
    end
  end

  @impl GenServer
  def init(_), do: {:ok, nil}
end
