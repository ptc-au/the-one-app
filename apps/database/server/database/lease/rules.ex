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
  one), or say why it takes nothing (`:not_up`, `:failed`, `:connected`), which, where the log names nobody, it takes
  anyway where none of the others ran the call (`:unrun`), unless it's stopping or isn't the network's active server.
  `takes` is `true`, or why it doesn't (`Database.Lease`'s `takes/1`): `:not_up`, as it isn't ready, `:not_active`, as
  the edge names another the network's active server (`OneCore.Servers.active?/0`), which alone takes, so a holder that
  is has its lease taken only once the edge moves it, or `:stopping`, as it's stopping and hands on what it holds, so
  takes nothing, whatever it's still running (`OneCore.Application.prep_stop/1`).
  `failed` is its `failed?/1`. `why` is `:unready`
  where it didn't pass the call, as the holder isn't ready (`OneCore.Placement`).
  """
  def taken(entries, holder, why, server, takes, failed) do
    case List.last(entries) do
      _free when not is_nil(holder) and entries == [] ->
        cond do
          takes != true -> takes
          failed -> :failed
          why == :relayed -> :connected
          true -> :take
        end

      free when free in [nil, %{server: nil}] ->
        cond do
          takes != true and (why != :unrun or takes in [:stopping, :not_active]) -> takes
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
  Which entry of the log a server opening the database reads it after: the one its copy kept on its own disk, `kept`,
  is the database as of (`nil` for none), where that isn't before the newest snapshot, `snapshot`, and otherwise that
  snapshot's. The entries before the older of the two snapshots kept are removed (`Database.Log`), so a copy from
  before the newest is read from its snapshot. A kept copy is never used without the entries after it: any server may
  have written them since.
  """
  def from(kept, snapshot) when is_integer(kept) and kept >= snapshot, do: kept
  def from(_kept, snapshot), do: snapshot

  @doc """
  Whether the log's entry `number` may have been removed, by `floor`, the log's floor read after it was written or
  found missing (`Database.Log`): a write there isn't in the log, and a log that ends there ends later.
  """
  def gone?(number, floor), do: number < floor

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
  `:lost` where another server wrote it, which took the lease, or it's `:gone`, removed as the log moved on past it
  (`Database.Log.next/2`). A log whose next entry is free is as new as there
  is, so a caller that has seen a newer number saw it of a log that's gone since, as one deleted and made anew.
  """
  def caught_up(nil), do: :current
  def caught_up({:unreached, why}), do: {:unreached, why}
  def caught_up(_entry), do: :lost

  @doc """
  What a look at the log's next entry in the background found, `{number, entry}`, the number being the last entry
  the server had read as it began, for a server that has read up to `now` and is `writing` an entry or not:
  `{:unreached, why}`, `:stale` (begun before this server read further), `:free`, `:writing` where it's this
  server's own write being logged, or `:lost` where another took it, or it's `:gone` as the log moved on past it.
  """
  def renewed({_number, {:unreached, why}}, _now, _server, _writing), do: {:unreached, why}
  def renewed({number, _entry}, now, _server, _writing) when number != now, do: :stale
  def renewed({_number, nil}, _now, _server, _writing), do: :free
  def renewed({_number, %{server: server}}, _now, server, true), do: :writing
  def renewed(_renewal, _now, _server, _writing), do: :lost

  @doc """
  What a lease held open under the codec `was` does with a call that brings `codec`, which its call opened the
  database's artifact with (`OneCore.Artifact`): `:brought`, where they're keys of the same artifact, as each call of
  an encrypted database brings its own, handed to this server for it from the edge or a slot (`Encryption.Codec`),
  so it runs the call under them and keeps them; and `:other` for another codec, which it closes for. A call runs
  under the keys it brought, so never under keys a server let go of since (`Cipher.forget/1`), and the newest call's
  are what the lease writes with once it's idle.
  """
  def keys({module, %{epoch: epoch}}, {module, %{epoch: held}}) when is_integer(epoch) and is_integer(held), do: :brought
  def keys(_codec, _was), do: :other
end
