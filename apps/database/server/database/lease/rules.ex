defmodule Database.Lease.Rules do
  @moduledoc pure: true
  @moduledoc """
  What `Database.Lease` decides, as plain functions of what it read, so they're checked alone
  (`apps/database/server/checks/lease.exs`): whose the lease is from the log, and whether a transaction is answered
  from the copy at once or after a look at the log's next entry.

  Writing the log's next entry only if absent is what keeps two servers from both writing (`Database.Log`). A copy
  answers what's in it at once, as the database as the log had it at the entry it's at, unless its caller has seen a
  newer entry or asked for the latest. No clock is read here: a lease's clocks are only how often it looks and how
  long it waits for others, so a clock that jumps, sleeps or runs at any rate makes it slower, never wrong.
  """

  @doc """
  Whose the lease is, by the log's last entry, `last` (`nil` for none), as read by `server`: `:take` it where it's
  free and this one `takes` (`Database.Lease`'s `takes?/1`), `{:follow, nil}` where it's free and this one doesn't,
  `:hold` where it names this one, and `{:follow, holder}` where it names another.
  """
  def found(last, server, takes)
  def found(free, _server, takes) when free in [nil, %{server: nil}], do: if(takes, do: :take, else: {:follow, nil})
  def found(%{server: server}, server, _takes), do: :hold
  def found(%{server: holder}, _server, _takes), do: {:follow, holder}

  @doc """
  What a server that follows `holder` does once that one didn't run a call passed to it, `why`, and it read what was
  logged after the last entry it read, `entries`: `:take` the lease, `{:follow, other}`, `:look` (the log names this
  one), or say why it takes nothing (`:not_up`, `:restarting`, `:failed`, `:connected`), which, where the log names
  nobody, it takes anyway where none of the others ran the call (`:unrun`). `takes` is `true`, or why it
  doesn't (`Database.Lease`'s `takes/1`: `:not_up`, or `:restarting` where it leaves it to a server restarting for an
  update, `leaves_to/2`), `failed` is its `failed?/1`, and `lost_to` the server that last took the lease from this one.
  """
  def taken(entries, holder, why, server, takes, failed, lost_to) do
    case List.last(entries) do
      _free when not is_nil(holder) and entries == [] ->
        cond do
          takes != true -> takes
          failed -> :failed
          why == :relayed and lost_to == holder -> :connected
          true -> :take
        end

      free when free in [nil, %{server: nil}] ->
        cond do
          takes != true and why != :unrun -> takes
          failed -> :failed
          true -> :take
        end

      %{server: other} when other != server ->
        {:follow, other}

      _this ->
        :look
    end
  end

  @doc """
  Whether a server holding the lease, whose copy is the database as the log's entry `number` left it, answers a
  transaction at once (`:now`) or looks at the log's next entry first (`:look`, `caught_up/1`): it looks where the
  caller has seen a newer entry than `number`, `at_least`, or asked for the latest, `:latest`.
  """
  def answers(_number, nil), do: :now
  def answers(_number, :latest), do: :look
  def answers(number, at_least) when is_integer(at_least) and at_least <= number, do: :now
  def answers(_number, _at_least), do: :look

  @doc """
  What a look at the log's next entry, begun after the transaction that asked for it, found, by a server holding the
  lease and not writing it: `:current` where it's free, so the copy is the database as of when the look began, and
  `:lost` where another server wrote it, which took the lease. A log whose next entry is free is as new as there
  is, so a caller that has seen a newer number saw it of a log that's gone since, as one deleted and made anew.
  """
  def caught_up(nil), do: :current
  def caught_up({:unreached, why}), do: {:unreached, why}
  def caught_up(_entry), do: :lost

  @doc """
  What a look at the log's next entry in the background found, `{number, entry}`, the number being the last entry
  the server had read as it began, for a server that has read up to `now` and is `writing` an entry or not:
  `{:unreached, why}`, `:stale` (begun before this server read further), `:free`, `:writing` where it's this
  server's own write being logged, or `:lost` where another took it.
  """
  def renewed({_number, {:unreached, why}}, _now, _server, _writing), do: {:unreached, why}
  def renewed({number, _entry}, now, _server, _writing) when number != now, do: :stale
  def renewed({_number, nil}, _now, _server, _writing), do: :free
  def renewed({_number, %{server: server}}, _now, server, true), do: :writing
  def renewed(_renewal, _now, _server, _writing), do: :lost

  @doc """
  Which of the other servers that may hold the lease, `others`, a server, `me`, leaves it to rather than take it, as
  one holding it hands it on to (`Database.Lease`): `:ready` where one that ranks above it is ready, `:restarting`
  where one that ranks above it, whose machine doesn't sleep, is stopping or starting to take an update, which takes
  seconds, and `nil` where there's none, so it takes it. Each says its `rank`, the lower the sooner, as calls are
  ranked too (`OneCore.Apps.rank/2`), so a call runs where its database is: one whose machine doesn't sleep before one
  that does (a laptop), then one that isn't overloaded before one that is (`OneCore.Load`), then whose data it is's own
  server before a group's and the network's. Each of `others` says whether it's `ready`, what it says it's doing
  (`status`, as the relay has it), whether its machine `sleeps`, and whether it's `updating`
  (`OneCore.Servers.updating?/1`).

  A laptop that took every lease an always-on server handed on as it restarted, as PTC's Surface did on each of
  ptc-network-server's updates (30 Nov), opened them all at once, didn't answer for 20 s, failed its reads of the log
  past `@renew_within`, and moved them back as that server came back seconds later: calls failed with "isn't
  answering right now" at each restart. Its calls wait for that server instead (`Database.transaction/3`). One that
  stops otherwise, as its machine shuts down, or went without saying, is neither, so the laptop takes the lease from
  it as before, where waiting would leave its calls unanswered until the relay says it stopped, a minute on. A machine
  kept busy by others' work, as PTC's `workspace` was by agents' builds, answered every call of its person's apps late
  while it held their databases (30 Nov). And a lease taken by the network's server while its person's own was busy
  stayed there once that one wasn't, its calls passed on to it from their own (30 Nov).

  What each says of its load is a hint, which may be stale, and two servers may each rank the other above: each then
  leaves the lease to the other, and a call one of them can't pass on is run there anyway (`Database.transaction/3`).
  Only where each ranks the other alike does it stay, so it moves only as what a server says changes, which a server
  says with a margin, never back and forth while that holds.
  """
  def leaves_to(me, others) do
    above = Enum.filter(others, &(&1.rank < me.rank))

    cond do
      Enum.any?(above, & &1.ready) -> :ready
      Enum.any?(above, &(not &1.sleeps and &1.updating and &1.status in ["starting", "stopping"])) -> :restarting
      true -> nil
    end
  end
end
