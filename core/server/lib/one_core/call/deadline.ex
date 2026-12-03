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

  A call's deadline goes down every hop, as gRPC propagates one: a server passing a call on gives the next what its
  own caller has left to wait, less a share of its own (`left/3`), and says it in the request (`_meta.timeout`). So the
  deepest server waiting is the first to give up, and says which server didn't answer, where each hop had the same
  30 s, and the outermost gave up first, blaming the next server for what one further in didn't do (PTC, 2 Dec).
  """

  # What a server keeps of its caller's time for itself, in milliseconds: to hear that the server it passed a call to
  # didn't answer in time and tell its own caller so, before that one gives up on it.
  @share 1_000
  def share, do: @share

  @doc """
  How long, in milliseconds, a server has to wait for one it passes a call to, at `now`: what's left until its caller
  stops waiting (`until`, `OneCore.Call.State.until/0`) less its own share, and at most `awaited`; `awaited` where
  nobody waits (`nil`). `0` where nothing's left, so it isn't passed on.
  """
  def left(nil, _now, awaited), do: awaited
  def left(until, now, awaited), do: min(awaited, max(until - now - @share, 0))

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
  it `:missed` where it didn't answer by then (`:late`), and `:answered` where it said anything. One that couldn't be
  reached was never asked, and one that went away after it was asked (`:stopped`) is restarting, which its presence
  says (`OneCore.Servers.presence/1`): neither says it's slow. A server restarting for a release was skipped for 15 s
  to 2 min after it was back and ready, for a call it went away from as it stopped (2-3 Dec, dig F2).
  """
  def heard(:late), do: :missed
  def heard(response) when response in [:unreachable, :stopped], do: nil
  def heard(_response), do: :answered
end
