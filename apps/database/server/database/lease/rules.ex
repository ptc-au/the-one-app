defmodule Database.Lease.Rules do
  @moduledoc """
  What `Database.Lease` decides, as plain functions of what it read and its clocks, so they're checked alone
  (`apps/database/server/checks/lease.exs`): whose the lease is from the log, how long a server that opened the
  database waits before it writes, and whether it may still answer from its copy.

  Writing the log's next entry only if absent is what keeps two servers from both writing (`Database.Log`), whatever
  their clocks. Answering from a copy without reading the log first is what the clocks are for: a server answers for
  `@lease_ttl` after it last saw the log's next entry free, and one that took the lease writes nothing for
  `@writes_after`, both by their own monotonic clocks. So a copy answers only what's still the database while those
  clocks run within a quarter of each other's speed over that time, which no doc promises (`checks/promises.ex`).
  """

  # How long, in milliseconds, a server answers from its copy after it last saw the log's next entry free, and how
  # long one that has just opened the database waits before it writes to it, from when it began reading the log
  # that names it.
  @lease_ttl 4_000
  @writes_after 5_000

  def lease_ttl, do: @lease_ttl
  def writes_after, do: @writes_after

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
  one), or say why it takes nothing (`:not_up`, `:failed`, `:connected`). `takes` and `failed` are `Database.Lease`'s
  `takes?/1` and `failed?/1`, and `lost_to` the server that last took the lease from this one.
  """
  def taken(entries, holder, why, server, takes, failed, lost_to) do
    case List.last(entries) do
      _free when not is_nil(holder) and entries == [] ->
        cond do
          not takes -> :not_up
          failed -> :failed
          why == :relayed and lost_to == holder -> :connected
          true -> :take
        end

      free when free in [nil, %{server: nil}] ->
        cond do
          not takes and why != :stopping -> :not_up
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
  How long, in milliseconds, `server`, which the log's `entries` since snapshot `snapshot` name as holding the lease,
  waits before it writes, from when it began reading them: by then one that held it before and doesn't know it lost
  it has stopped answering from its copy (`proved?/2`), since it last saw the entry naming this server free before
  that was written. A new database, whose log is only this server taking its lease, has nothing anyone could answer
  from, so it writes at once, as does one whose last holder handed it on, which it did once it answered nothing more.
  """
  def wait(entries, snapshot, server) do
    case Enum.take(entries, -2) do
      [%{server: nil}, %{server: ^server}] -> 0
      [%{server: ^server}] when snapshot == 0 -> 0
      _held -> @writes_after
    end
  end

  @doc """
  Whether a server may answer from its copy at `now`, both its clocks (`{monotonic, system}` ms), having last seen the
  log's next entry free at `proved`: within `@lease_ttl` of it by both, the monotonic one, which never goes back, and
  the system's, which goes on while the machine sleeps.
  """
  def proved?(nil, _now), do: false

  def proved?({monotonic, system}, {now_monotonic, now_system}),
    do: now_monotonic < monotonic + @lease_ttl and now_system >= system and now_system < system + @lease_ttl

  @doc """
  What a look at the log's next entry found, `{began, number, entry}`, for a server that has read up to `now` and is
  `writing` an entry or not: `{:unreached, why}`, `:stale` (begun before this server read further), `{:proved, began}`
  where it was free, `:writing` where it's this server's own write being logged, or `:lost` where another took it.
  """
  def renewed({_began, _number, {:unreached, why}}, _now, _server, _writing), do: {:unreached, why}
  def renewed({_began, number, _entry}, now, _server, _writing) when number != now, do: :stale
  def renewed({began, _number, nil}, _now, _server, _writing), do: {:proved, began}
  def renewed({_began, _number, %{server: server}}, _now, server, true), do: :writing
  def renewed(_renewal, _now, _server, _writing), do: :lost
end
