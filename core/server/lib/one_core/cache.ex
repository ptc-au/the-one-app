defmodule OneCore.Cache do
  @moduledoc """
  Caches, each by its name, in one ETS table, where an invalidate wins over a fetch in flight: what a fetch read
  before its key, or the whole cache, was invalidated is never given out afterwards, though it finishes after the
  invalidate.

  Cachex (its `fetch/4` courier) and ConCache (`get_or_store/3` against a cleared table) each store what such a fetch
  read, and Nebulex doesn't keep a fetch apart at all. So each value is kept here with the generations of its key and
  of the whole cache when its fetch began, and is given out only while both are still those.

  A key that isn't kept is fetched once however many ask for it at once, as Go's `singleflight` does: the first to ask
  fetches it, and the others wait for that and are given what it gave, or raise what it raised. One that asks after an
  invalidate fetches anew, as what's in flight may be from before it. If the process fetching ends without saying, as
  a hook stopped for taking too long does (`OneCore.Hooks.within/3`), the first waiting fetches it instead. A fetch
  that would wait for one that waits for it, however many fetches between, fetches it itself instead, as a database
  breaks a deadlock: on PTC's systems server (30 Nov) a token's fetch forwarded a call that waited for a server's
  presence, whose fetch signed its request with the kept tokens and waited for that token's, and every process that
  then signed a request waited behind them, for hours, answering nothing.

  The table is made once, as the server starts (`table/0`), and a cache is only a name in it.
  """

  @doc "Makes the table every cache is kept in. Whatever calls this owns it, and it goes when that ends."
  def table, do: :ets.new(__MODULE__, [:named_table, :public, read_concurrency: true])

  @doc """
  The value kept for `key` in `cache`, or else what `fetch` gives, as Cachex's `fetch/4` takes it: `{:commit, value}`
  keeps `value`, `{:commit, value, expire: ms}` keeps it for that long, and `{:ignore, value}` gives it without
  keeping it.
  """
  def fetch(cache, key, fetch) do
    generations = generations(cache, key)

    case kept(cache, key, generations) do
      {:ok, value} -> value
      :error -> flight(cache, key, generations, fetch)
    end
  end

  @doc "The value kept for `key` in `cache`, or `nil`: it never fetches, or waits for a fetch under way."
  def get(cache, key) do
    case kept(cache, key, generations(cache, key)) do
      {:ok, value} -> value
      :error -> nil
    end
  end

  defp kept(cache, key, generations) do
    now = :erlang.monotonic_time(:millisecond)

    case :ets.lookup(__MODULE__, {:value, cache, key}) do
      [{_, value, ^generations, until}] when until == nil or until > now -> {:ok, value}
      _ -> :error
    end
  end

  # Fetches `key`, or waits for the process already fetching it, which tells those waiting (`OneCore.Waiting`) how it
  # went, each at the alias it waits at. One that registers to wait after it was told finds it gone, and asks again.
  defp flight(cache, key, generations, fetch) do
    flight = {:flight, cache, key, generations}
    ref = make_ref()

    if :ets.insert_new(__MODULE__, {flight, self(), ref}) do
      went =
        try do
          {:ok, store(cache, key, generations, fetch.())}
        catch
          kind, reason -> {kind, reason, __STACKTRACE__}
        after
          :ets.delete(__MODULE__, flight)
        end

      Registry.dispatch(OneCore.Waiting, {__MODULE__, ref}, fn waiting -> for {_, waiter} <- waiting, do: send(waiter, {__MODULE__, ref, went}) end)
      fetched(went)
    else
      waited(cache, key, fetch, flight)
    end
  end

  defp waited(cache, key, fetch, flight) do
    case :ets.lookup(__MODULE__, flight) do
      [] ->
        fetch(cache, key, fetch)

      # A fetch that asks for its own key again fetches it again, rather than wait for itself.
      [{^flight, fetching, _ref}] when fetching == self() ->
        store(cache, key, elem(flight, 3), fetch.())

      [{^flight, fetching, ref}] ->
        # It says whom it waits for before it looks whether that one waits for it, so of two that would wait for each
        # other at once, at least the second sees the first. A registration goes with its process, however it ends.
        {:ok, _} = Registry.register(OneCore.Waiting, {__MODULE__, :waits, fetching}, nil)
        went = if waits_for?(fetching, self(), []), do: :cycle, else: wait(flight, fetching, ref)
        Registry.unregister(OneCore.Waiting, {__MODULE__, :waits, fetching})

        case went do
          :again -> fetch(cache, key, fetch)
          # One whose wait would come back to it fetches it itself, as one that asks for its own key again does.
          :cycle -> store(cache, key, elem(flight, 3), fetch.())
          went -> fetched(went)
        end
    end
  end

  # Waits for `fetching` to say how its fetch went, or `:again` where it ended without saying.
  defp wait(flight, fetching, ref) do
    # A reply is to an alias that's let go of when it stops waiting, as a GenServer call's is (Process.alias/1), so
    # one that's told as it stops is dropped by the VM, not left in the mailbox of a process that never waits for it
    # again, as `OneCore.Servers.Aside`'s.
    waiter = Process.alias()
    {:ok, _} = Registry.register(OneCore.Waiting, {__MODULE__, ref}, waiter)
    monitor = Process.monitor(fetching)

    went =
      if :ets.lookup(__MODULE__, flight) == [{flight, fetching, ref}] do
        receive do
          {__MODULE__, ^ref, went} -> went
          {:DOWN, ^monitor, :process, _, _} -> :ets.delete_object(__MODULE__, {flight, fetching, ref}) && :again
        end
      else
        :again
      end

    Process.demonitor(monitor, [:flush])
    Process.unalias(waiter)

    receive do
      {__MODULE__, ^ref, _} -> :ok
    after
      0 -> :ok
    end

    Registry.unregister(OneCore.Waiting, {__MODULE__, ref})
    went
  end

  # Whether `process` waits, through the processes it waits for, for `waiter`.
  defp waits_for?(process, waiter, seen) do
    Enum.any?(Registry.keys(OneCore.Waiting, process), fn
      {__MODULE__, :waits, ^waiter} -> true
      {__MODULE__, :waits, next} -> next not in seen and waits_for?(next, waiter, [process | seen])
      _other -> false
    end)
  end

  defp fetched({:ok, value}), do: value
  defp fetched({kind, reason, stacktrace}), do: :erlang.raise(kind, reason, stacktrace)

  defp store(cache, key, generations, {:commit, value, expire: ms}),
    do: store(cache, key, generations, value, :erlang.monotonic_time(:millisecond) + ms)

  defp store(cache, key, generations, {:commit, value}), do: store(cache, key, generations, value, nil)
  defp store(_cache, _key, _generations, {:ignore, value}), do: value

  # A fetch that began before an invalidate gives what it read to whoever asked, and keeps nothing over what was
  # fetched since.
  defp store(cache, key, generations, value, until) do
    if generations(cache, key) == generations, do: :ets.insert(__MODULE__, {{:value, cache, key}, value, generations, until})
    value
  end

  defp generations(cache, key),
    do:
      {:ets.lookup_element(__MODULE__, {:generation, cache}, 2, 0),
       :ets.lookup_element(__MODULE__, {:generation, cache, key}, 2, 0)}

  @doc "Keeps `value` for `key` in `cache` for `expire` milliseconds, over what's kept, until the key or the cache is invalidated."
  def put(cache, key, value, expire) do
    :ets.insert(__MODULE__, {{:value, cache, key}, value, generations(cache, key), :erlang.monotonic_time(:millisecond) + expire})
    :ok
  end

  @doc "Invalidates everything `cache` keeps, so each key is fetched again when next asked for."
  def invalidate(cache) do
    :ets.update_counter(__MODULE__, {:generation, cache}, 1, {{:generation, cache}, 0})
    :ets.match_delete(__MODULE__, {{:value, cache, :_}, :_, :_, :_})
    :ok
  end

  @doc "Invalidates what `cache` keeps for `key`, so it's fetched again when next asked for."
  def invalidate(cache, key) do
    :ets.update_counter(__MODULE__, {:generation, cache, key}, 1, {{:generation, cache, key}, 0})
    :ets.delete(__MODULE__, {:value, cache, key})
    :ok
  end

  @doc "The keys `cache` keeps a value for."
  def keys(cache), do: for([key] <- :ets.match(__MODULE__, {{:value, cache, :"$1"}, :_, :_, :_}), do: key)
end
