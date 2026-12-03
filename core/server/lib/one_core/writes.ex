defmodule OneCore.Writes do
  @moduledoc """
  A write asked more than once is done once, by its idempotency key, as Stripe's API and the IETF's
  `Idempotency-Key` header have one. A client says a key in the `_meta` of a `tools/call` of a tool that doesn't only
  read, `idempotencyKey`, and says the same key each time it asks that call again, of this server or another. The
  server that runs it claims the key first, in the bucket, `<whoever it runs for>/writes/<key>`, with a write that's
  made only where there's nothing (`OneCore.Bucket.write/2`), just before its tool runs, so a server stuck before then
  holds nothing. Another server asked it again answers what the first answered, kept for a day, once it's done: while
  it runs, it waits for it (`@awaited`).

  A server passing a call on passes its key on (`OneCore.Call`). The request that holds its claim names the server it
  passes it to (`passing/1`), which takes the claim over before it runs it, and takes it back once it gives up on that
  server (`kept/0`). Each is a replace on the condition that nothing changed it meanwhile, so of the two, only one runs
  it: so a write passed to a server that's stuck is safe to run elsewhere, as one that only reads is. A claim whose
  request didn't run it after all is given back, or released for the next to take, by a replace too, never removed:
  the bucket removes on no condition, so a removal sent again that landed late would remove the next one's claim. And
  a claim's write sent again that finds another's is decided by what that claim says, as one that found it at once. A request that
  doesn't hold it, as one asked again of the server running the first, passes nothing on, and waits for the one that
  does: the claim is the request's, by its `claim`, not its server's.

  What it answered can hold secrets, as a Vault call's answer does, so it's kept encrypted to the device that asked
  (`client::sealed`), whose key is in every request it makes, with X-Wing to the X-Wing key it says with a write, or
  with X25519 for a device on a build from before that says none: any server hands it back, and only that device
  opens it.
  A call from no device, as one over the web, has only that it's done kept, which it's answered as an error, and its
  client reads again what it did.

  A key is `<milliseconds since 1970 when it was made>-<random>`, so what's past its day goes by its name alone.
  A server that claims a write and then gets stuck still holds it, as Stripe's does: a call waiting for it is told
  it's still being done there, once its wait is over, until that server comes back.

  A client asks a write again (`resent`) only of a server that speaks the protocol from which servers keep to keys,
  by saying it speaks only that one, and a server runs it only where every server that could have been asked it
  first speaks it too: one from before would have run it without claiming it.
  """
  require Logger
  alias OneCore.{Bucket, Cache, Iroh, Protocol, Server, Servers}
  alias OneCore.Call.State

  # The protocols that keep to idempotency keys (`core/protocol.json`).
  @keys %{"oldest" => 2, "newest" => 2}

  # How long what a write answered is kept, in milliseconds.
  @kept :timer.hours(24)

  # How long a call waits for the server running its write to answer it, in milliseconds, before it says it's still
  # being done there: well within the minute an MCP client waits for an answer (the TypeScript SDK's
  # `DEFAULT_REQUEST_TIMEOUT_MSEC`), past the few seconds a busy server takes. The bucket says nothing when a claim
  # changes, so it's read again, as a client asks after a task (`OneCore.Tasks`): first after `@look`, each wait
  # twice the last up to `@looks_most` (exponential backoff), until the waits add up to `@awaited`. It counts what it
  # waited rather than reading a clock, so how long is liveness alone, and the model checker steps through it.
  @awaited 30_000
  @look 250
  @looks_most 2_000

  @doc """
  How long, in milliseconds, a write is waited for where another server runs it: one asked again waits this long for
  the first (`claim/4`), and one passed on that isn't safe to ask again this long for the server it was passed to
  (`OneCore.Call.Deadline`).
  """
  def awaited, do: @awaited

  @doc """
  What a write is answered whose outcome isn't known yet, as one still being done elsewhere (`claim/4`), or one whose
  database write the bucket hasn't answered (`Database.Lease`): never that it failed, as it may yet be done.
  """
  def taking_longer,
    do: "This is taking longer than usual. It's done only once, so look again in a moment rather than doing it again."

  @doc "Whether the server whose key is `server` keeps to idempotency keys, so a write is safe to ask of it again."
  def keeps?(server), do: Protocol.overlap?(Servers.protocol(server), @keys)

  @doc """
  The write a `tools/call` for `subject` is, from what its request says (`meta`), the machine that asked (`from`,
  `nil` for the edge) and the device it was for (`client`, `OneCore.Call.client/1`): `nil` where it says no key.
  `claim` names this request's claim, which is the one it answers. `acting` says who acts for it, as the apps that
  decide who's in a group say, which are above this (`OneCore.Mcp`): whether this server acts for whose it is (`here`),
  and so keeps its key, and, for one asked again, the servers that could have been asked it first (`asked`).
  """
  def asked(%{"idempotencyKey" => key} = meta, from, client, subject, acting) do
    %{
      key: key,
      subject: subject,
      here: acting.here,
      asked: acting.asked,
      resent: meta["resent"] == true,
      from: from,
      to: if(client["web"] != true, do: client["device"]),
      x_wing: client["x_wing"],
      claim: Base.url_encode64(:crypto.strong_rand_bytes(12), padding: false)
    }
  end

  def asked(_meta, _from, _client, _subject, _acting), do: nil

  @doc """
  Claims the write this process's call is, where its request says a key and its tool `tool` neither only reads nor
  does what it did when asked again (`idempotent`, as MCP's `idempotentHint` says), just
  before it runs, as `name` with `inputs` (as asked, before any hook changed them) for `{actor, subject}`. Gives `:run`
  where it runs here, `{:done, result}` with what it answered where it ran already or once it's done where it runs,
  or `{:not_run, why}` where it isn't to run here: it's still being done elsewhere, or the key isn't one, or was used for another call. That's an error
  (`WRITE_NOT_RUN`), which a client that asked it again tells from an answer (`OneCore.Mcp`).
  """
  def claim(tool, name, inputs, {actor, subject}) do
    with {_id, %{write: %{} = write}} <- State.current(),
         false <- tool[:read_only] == true or tool[:idempotent] == true,
         path when is_binary(path) <- path(write) do
      claimed(write, path, asked(name, inputs), actor, subject)
    else
      {:error, why} -> {:not_run, why}
      _ -> :run
    end
  end

  defp claimed(write, path, asked, actor, subject) do
    record = %{"server" => Server.key(), "claim" => write.claim, "actor" => actor, "asked" => asked, "status" => "running"}

    swept(subject)

    with :ok <- resendable(write),
         :exists <- written(path, record) do
      existing(path, write, asked, actor)
    else
      :ok -> :run
      {:error, why} -> {:not_run, why}
    end
  end

  defp existing(path, write, asked, actor) do
    with {:ok, data, tag} <- Bucket.read(path),
         %{"actor" => ^actor, "asked" => ^asked} = record <- JSON.decode!(data) do
      me = Server.key()
      claim = write.claim

      case record do
        %{"status" => "done"} ->
          done(record["sealed"])

        # Let go by a request that didn't run it (`answered/2`): it's this one's to take.
        %{"status" => "released"} ->
          case replaced(path, Map.merge(record, %{"server" => me, "claim" => claim, "status" => "running"}), tag) do
            :ok -> :run
            :changed -> existing(path, write, asked, actor)
          end

        # Passed here by the server that holds it, as one whose call ends where what it needs is: taken over, keeping
        # whose claim it was, which it's given back to where it doesn't run here after all (`answered/2`).
        %{"server" => server, "to" => ^me} when server == write.from ->
          taken = %{record | "server" => me, "claim" => write.claim, "to" => nil}
          taken = Map.put(taken, "from", %{"server" => server, "claim" => record["claim"]})

          case replaced(path, taken, tag) do
            :ok -> :run
            :changed -> existing(path, write, asked, actor)
          end

        _running ->
          with :ok <- awaited(path, nil), do: existing(path, write, asked, actor)
      end
    else
      :absent -> {:not_run, "That idempotency key is past its day: a client gives each write a key of its own"}
      _other -> {:not_run, "That idempotency key was used for another call: a client gives each write a key of its own"}
    end
  end

  # What the server running the write claimed at `path` answered it, `{:done, result}`, once it's done, or
  # `{:not_run, why}` where it isn't once `@awaited` is waited: a write is never said to have failed for being slow
  # where it ran. Where the request that claimed it lets it go, not having run it after all (`answered/2`), it's this
  # request's to run, `:ok`: given back, where `mine` is the claim of the request that passed it on and it's that one
  # waiting, or released.
  defp awaited(path, mine, waited \\ 0) do
    with {:ok, data, _tag} <- Bucket.read(path),
         %{"status" => "running", "server" => server, "claim" => claim} when claim != mine <- JSON.decode!(data) do
      if waited < @awaited do
        wait = waited |> max(@look) |> min(@looks_most)
        Process.sleep(wait)
        awaited(path, mine, waited + wait)
      else
        Logger.warning("A write asked again is still being done on #{Servers.name(server) || server}")
        {:not_run, taking_longer()}
      end
    else
      %{"status" => "done"} = record -> done(record["sealed"])
      %{"status" => "running", "claim" => ^mine} -> :ok
      %{"status" => "released"} -> :ok
      :absent -> {:not_run, "That idempotency key is past its day: a client gives each write a key of its own"}
    end
  end

  # What a write that ran answered, as MCP's `tools/call` answers it: encrypted to the device that asked, in `_meta`,
  # which that device opens in its place. One from no device has only that it's done kept, which isn't an answer that
  # says what its tool's `outputSchema` does, as MCP has every answer of a tool with one, so it's an error: its client
  # reads again what it did.
  defp done(sealed) when is_binary(sealed),
    do: {:done, %{content: [%{type: "text", text: "This was done when it was first asked."}], _meta: %{sealed: sealed}}}

  defp done(nil), do: {:not_run, "This was done when it was first asked. Read again what it changed to see it."}

  # A write asked again is run only where every server that could have been asked it first keeps to keys.
  defp resendable(%{resent: false}), do: :ok

  defp resendable(%{resent: true, asked: asked}) do
    older = Enum.reject(asked, &keeps?/1)

    if older == [],
      do: :ok,
      else: {:error, "#{Enum.map_join(older, ", ", &(Servers.name(&1) || &1))} would run a write asked again without " <> "knowing it was asked before, until it's updated, so this isn't asked again here"}
  end

  @doc """
  Names `server` as the one this process's write is passed to, where this request holds its claim, so that one takes
  it over (`claim/4`), before it's asked it.
  """
  def passing(server), do: held(&Map.put(&1, "to", server))

  @doc """
  Takes back this process's write from the server it was passed to, which didn't answer: `:ok` where this request holds
  it, or nothing does, or else what it answered once it's done (`claim/4`), which ends the call: that server took it
  over meanwhile, or it's another request's, as the first ask's where this one is it asked again.
  """
  def kept do
    case held(&Map.put(&1, "to", nil)) do
      {:not_held, path} -> awaited(path, elem(State.current(), 1).write.claim)
      _held_or_none -> :ok
    end
  end

  # Changes the claim at this process's write's path by `change`, where this request holds it, running: `{:held, path}`
  # once it's changed, `{:not_held, path}` where it's another request's, here or on another server, or done, and `nil`
  # where there's none.
  defp held(change) do
    with {_id, %{write: %{} = write}} <- State.current(),
         path when is_binary(path) <- path(write),
         {:ok, data, tag} <- Bucket.read(path) do
      record = JSON.decode!(data)

      cond do
        record["claim"] != write.claim or record["status"] != "running" -> {:not_held, path}
        replaced(path, change.(record), tag) == :ok -> {:held, path}
        true -> held(change)
      end
    else
      _ -> nil
    end
  end

  @doc """
  Keeps what this request's write answered, `outcome` as MCP's `tools/call` ends (`{:ok, result}`, or a JSON-RPC
  error), where it claimed it, for a day, in the background: so the answer goes at once, and one asked again meanwhile
  is told it's still running. A call made a task is answered by its task, once it ends.
  """
  def answered(nil, _outcome), do: :ok

  # A task is the call's answer once it ends (`OneCore.Tasks`), not when it's made: the call goes on, and may be passed
  # on to the server holding what it needs, which must not find it done.
  def answered(_write, {:ok, %{"resultType" => "task"}}), do: :ok

  # One that didn't run is let go, as Stripe keeps no result for a request that never began executing: no server that
  # runs it answered (`UNAVAILABLE`, `OneCore.Status`), or it was passed here and this server would only pass it on
  # again (`OneCore.Call`'s `:forwarding_loop`). It's let go before it's answered, so the server that passed it here
  # finds its claim back as it hears that, and runs it itself or asks the next (`kept/0`).
  def answered(write, {:ok, %{isError: true, _meta: %{error: %{"code" => 14}}}}), do: let_go(write)
  def answered(write, {:error, :forwarding_loop, _why}), do: let_go(write)

  def answered(write, outcome) do
    Task.Supervisor.start_child(OneCore.Asks, fn -> keep(write, outcome) end)
    :ok
  end

  @doc "Keeps what the write this request ran answered, `outcome`, where it holds its claim, as `answered/2` does in the background."
  def keep(write, outcome) do
    with path when is_binary(path) <- path(write) do
      claim = write.claim

      kept(path, fn
        nil ->
          nil

        was ->
          case JSON.decode!(was) do
            %{"claim" => ^claim, "status" => "running"} = record ->
              JSON.encode!(Map.merge(record, %{"status" => "done", "sealed" => sealed(write, outcome)}))

            _theirs ->
              was
          end
      end)
    end
  end

  # `Bucket.update/2`, read again where the bucket couldn't say whether its replace landed: `change` gives what's there
  # where it did.
  defp kept(path, change) do
    Bucket.update(path, change)
  rescue
    Bucket.Ambiguous -> kept(path, change)
  end

  # A claim is changed only by a replace on the condition that it's the one read, a release too, never removed: the
  # bucket removes on no condition (`checks/assumptions.exs`), so a removal sent again that landed late would remove
  # the claim of the request that took it after.
  defp let_go(write) do
    with path when is_binary(path) <- path(write),
         {:ok, data, tag} <- Bucket.read(path),
         {:replace, record} <- let_go(JSON.decode!(data), write.claim),
         :changed <- replaced(path, record, tag),
         do: let_go(write)

    :ok
  end

  # What's left of the claim `record` where the request whose claim is `claim` didn't run its write: given back to the
  # request it took it over from (`claim/4`), released where it claimed it first, for whichever request asks it next,
  # and kept as it is where it isn't this request's, is done, or names a server it's passed to, which may take it over.
  defp let_go(%{"claim" => claim, "status" => "running"} = record, claim) do
    case record do
      %{"to" => to} when to != nil -> :kept
      %{"from" => %{"server" => server, "claim" => theirs}} -> {:replace, %{Map.delete(record, "from") | "server" => server, "claim" => theirs}}
      _claimed_here -> {:replace, record |> Map.take(["actor", "asked"]) |> Map.put("status", "released")}
    end
  end

  defp let_go(_record, _claim), do: :kept

  # A claim's write or replace that the bucket refused once it was sent again, finding another's there
  # (`Bucket.Ambiguous`), is `:exists` or `:changed`, as one another's beat: whether this one landed first or not, the
  # claim there is now another's, which is read again and decided by.
  defp written(path, record) do
    Bucket.write(path, JSON.encode!(record))
  rescue
    Bucket.Ambiguous -> :exists
  end

  defp replaced(path, record, tag) do
    Bucket.replace(path, JSON.encode!(record), tag)
  rescue
    Bucket.Ambiguous -> :changed
  end

  defp sealed(%{to: nil}, _outcome), do: nil

  defp sealed(%{to: to, x_wing: x_wing, key: key}, outcome) do
    answer =
      case outcome do
        {:ok, result} -> %{result: result}
        {:error, why} -> %{error: %{code: -32000, message: why}}
        {:error, code, why} -> %{error: %{code: code, message: why}}
        {:error, code, why, data} -> %{error: %{code: code, message: why, data: data}}
      end

    {:ok, sealed} = Iroh.seal(to, x_wing, about(key), JSON.encode!(answer))
    Base.encode64(sealed)
  end

  # What an answer is encrypted for, which the device that opens it says too (`core/client/src/rpc.rs`).
  defp about(key), do: "one/writes/1/answer\n" <> key

  # Where a write's key is kept for whoever it's for, on a server that acts for them, or `nil` on one that passes it on.
  defp path(%{subject: subject, key: key, here: here}) do
    cond do
      not is_binary(key) or not (key =~ ~r/^[0-9]{13}-[A-Za-z0-9_-]{16,64}\z/) ->
        {:error, "An idempotency key is <milliseconds since 1970>-<16 to 64 random letters, digits, - or _>"}

      expired?(key) ->
        {:error, "That idempotency key is past its day: a client gives each write a key of its own"}

      here ->
        "#{subject}/writes/#{key}"

      true ->
        nil
    end
  end

  # Removes what's kept of `subject`'s writes past their day, in the background, as a write is claimed, at most once an
  # hour on each server: so none is kept much past its day, however few are written, as `OneCore.Tasks` removes tasks.
  # A key says when it was made, so nothing is read to tell.
  defp swept(subject) do
    Cache.fetch(__MODULE__, {:swept, subject}, fn ->
      Task.Supervisor.start_child(OneCore.Asks, fn ->
        for path <- Bucket.list("#{subject}/writes/"), expired?(Path.basename(path)), do: Bucket.remove(path)
      end)

      {:commit, true, expire: :timer.hours(1)}
    end)
  end

  defp expired?(key) do
    [made | _] = String.split(key, "-", parts: 2)
    String.to_integer(made) < System.system_time(:millisecond) - @kept
  end

  # What a call asked, so a key said again for another is found out.
  defp asked(name, inputs),
    do: Base.url_encode64(:crypto.hash(:sha256, :erlang.term_to_binary({name, inputs}, [:deterministic])), padding: false)
end
