defmodule OneCore.Hooks.Observer do
  @moduledoc """
  One app's observing on this server, for whoever it was deployed for: what it observes waits here and is told
  it in turn, where it happened (`OneCore.Apps.Calls.observe/3`). So what happened never waits on an app that
  observes it, and what's observed meanwhile is told under one hold of the app's version: a busy server holds it
  once for many calls, not once each.
  """
  use GenServer, restart: :temporary
  alias OneCore.Apps.Calls

  @doc "What runs every app's observing: where each is registered, and what starts it."
  def children, do: [{Registry, keys: :unique, name: __MODULE__}, {DynamicSupervisor, name: OneCore.Hooks}]

  @doc "Tells the app `name`, deployed for `at`, about `hook`, for `asked`. It's told once it was told what came before."
  def notify(at, name, hook, about, principal), do: send(of(at, name), {:observed, {hook, about, principal}})

  defp of(at, name) do
    with :undefined <- Registry.whereis_name({__MODULE__, {at, name}}) do
      case DynamicSupervisor.start_child(OneCore.Hooks, {__MODULE__, {at, name}}) do
        {:ok, observer} -> observer
        {:error, {:already_started, observer}} -> observer
      end
    end
  end

  @doc """
  Waits for each app's observing to be told what it was given by now, until `until` by the monotonic clock, in
  milliseconds, as a server stopping does (`OneCore.Application.prep_stop/1`), so an observer isn't cut partway. Gives
  how many hadn't been told by then.
  """
  def drain(until) do
    Enum.count(DynamicSupervisor.which_children(OneCore.Hooks), fn {_id, observer, _type, _modules} ->
      try do
        GenServer.call(observer, :drained, max(until - System.monotonic_time(:millisecond), 0)) != :ok
      catch
        :exit, _why -> true
      end
    end)
  end

  def start_link(app), do: GenServer.start_link(__MODULE__, app, name: {:via, Registry, {__MODULE__, app}})

  @impl true
  def init(app), do: {:ok, app}

  # Answered once what it was given before is told, as messages are taken in order.
  @impl true
  def handle_call(:drained, _from, app), do: {:reply, :ok, app}

  @impl true
  def handle_info({:observed, observed}, {at, name} = app) do
    Calls.observe(at, name, [observed | more()])
    {:noreply, app}
  end

  # What else was observed by now.
  defp more do
    receive do
      {:observed, observed} -> [observed | more()]
    after
      0 -> []
    end
  end
end
