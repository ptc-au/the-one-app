defmodule OneCore.Call.Deadline do
  @moduledoc pure: true
  @moduledoc """
  How long a server passed a call has to answer it, as a gRPC call has a deadline, and what its answer tells the
  circuit breaker (`OneCore.Asks`): plain functions, checked in every interleaving of what the servers do
  (`core/server/checks/passed.exs`).

  A server's endpoint says it's still running a call every second for as long as it hasn't answered, whether or not
  anything moves (`one_core_iroh`), so a server that's connected but stuck held whoever waited for it for as long as
  it stayed up: a Vault fetch passed to the server holding its database's lease waited 21 minutes, till that server
  restarted (PTC, 1 Dec). So every call passed on ends by its deadline, but a task's, which nobody waits for. What's
  safe to ask again then goes to the next server; what isn't says it may or may not have been done, and isn't run
  again here.
  """

  @doc """
  The deadline, in milliseconds, of a call passed to a server, by its `kind`: `:task`, which nobody waits for, so
  it has none (`:infinity`); `:again`, safe to ask again, which has what the circuit breaker gives it of its caller's
  deadline (`OneCore.Asks.within/3`), and at most `awaited`; and `:once`, which may be being done however short its
  caller's deadline is, so it has `awaited`. `:skip` where the breaker is open: it isn't asked, so it didn't run there.
  """
  def deadline(:task, _breaker, _awaited), do: :infinity
  def deadline(_kind, {:skip, _in}, _awaited), do: :skip
  def deadline(:again, breaker, awaited), do: min(breaker, awaited)
  def deadline(:once, _breaker, awaited), do: awaited

  @doc """
  What a server's `response` to a call passed on with a deadline tells the circuit breaker (`OneCore.Asks.next/3`):
  it `:missed` where it didn't answer by then (`:late`) or went away after it was asked (`:stopped`), and
  `:answered` where it said anything. One that couldn't be reached was never asked, which says nothing of it.
  """
  def heard(response) when response in [:late, :stopped], do: :missed
  def heard(:unreachable), do: nil
  def heard(_response), do: :answered
end
