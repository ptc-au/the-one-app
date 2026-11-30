defmodule OneCore.Events.Sender do
  @moduledoc """
  The process that tells an app's events and sends its webhooks (`OneCore.Events.redeliver/1`) once the call that kept
  them has answered, so what a hook takes to answer, or never answers, holds up no call. There's one for each app, for
  whoever it runs for, on each server: started when first asked for, kept after, and started again by the next call if
  it stopped. It does what's kept in the app's database, so it holds nothing itself: what it didn't get to, because it
  or its server stopped, is the database's timer's.

  It does one thing at a time, so one hook that's slow holds up the others of that app's events for as long as it
  takes, and no longer than ten seconds each (`OneCore.Hooks.within/3`). Calls that kept events while it was busy
  are answered one pass later.
  """
  use GenServer, restart: :temporary
  alias OneCore.{Call, Events}

  @doc "Has the sender of the app whose call is `call`, for whoever it runs for, do what's kept since it last did, and answers at once."
  def wake(%Call{own: own} = call) do
    pid =
      case DynamicSupervisor.start_child(__MODULE__.Supervisor, {__MODULE__, own.prefix}) do
        {:ok, pid} -> pid
        {:error, {:already_started, pid}} -> pid
      end

    # As a task is asked on behalf of the process that starts it: what's checking or tracing that call follows it here.
    GenServer.cast(pid, {:wake, call, [self() | Process.get(:"$callers", [])]})
  end

  def start_link(key), do: GenServer.start_link(__MODULE__, nil, name: {:via, Registry, {__MODULE__.Registry, key}})

  @impl true
  def init(nil), do: {:ok, nil}

  @impl true
  def handle_cast({:wake, call, callers}, nil) do
    flush()
    Process.put(:"$callers", callers)
    Events.redeliver(call)
    {:noreply, nil}
  end

  # The calls that woke it already: what they kept is kept, so the one pass below tells it all.
  defp flush do
    receive do
      {:"$gen_cast", {:wake, _call, _callers}} -> flush()
    after
      0 -> :ok
    end
  end
end
