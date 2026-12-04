defmodule Backups.Run do
  @moduledoc """
  Backing up to a destination, checking what's there, and restoring from it into the running network.

  A backup leaves out what the network's servers make again when it's missing, as backups leave out a build cache:
  what's under `OneCore.Bucket.cache/1`.

  A backup lists the bucket with each blob's tag (`OneCore.Bucket.stream_tagged/1`), a page at a time, and reads only
  the blobs whose tag isn't the one the last backup there had, as restic reads only files whose metadata changed: a
  blob with the same tag is the same blob. The last backup's list of blobs, which is kept at the destination, is read
  from its file as the bucket's pages are, in the order the bucket lists, as a merge of two sorted lists is, so a backup
  holds a page of each however many blobs there are. It sends each blob the destination hasn't been sent before, by
  what's in it, as an object of its own: the blob as it is, under a random name. Then it sends the backup's list of
  blobs, named by when the backup began. What was sent is kept here, so the destination's objects are listed only to find
  the ones nothing holds; a backup's list is read back from there, by the digest kept here, when what it holds is needed.

  A database is a snapshot and a log after it, where a snapshot is written whole and then the ones before the
  newest two are removed, and the log is only added to, its entries before the older snapshot being replaced by
  empty ones two days after (`Database.Log`). So the logs and the snapshots are listed last, once the rest is read,
  each database's log before its snapshots, as their names sort: the snapshots a backup holds are the newest as the
  last of the backup began, and the log it holds is whole from the older of those on for as long as a backup takes,
  so it holds the database as it was at some moment, whatever was written meanwhile.

  Old backups go by the rule `Backups` says, and with them the objects no backup kept holds any more, and the
  orphans: an object sent but not yet recorded when a backup was cut short stays there, which no backup holds, until
  it's older than any backup that could still record it (`@orphaned`).

  A backup under way is a row of `runs`, written before anything is sent, so every app and agent sees it, and a second
  one to the same destination, as the hourly job and Back Up Now at once, is refused. It goes when the backup is done
  or has failed, and a failure is kept as the destination's problem. Its server counts in `beats` every 15 seconds
  that it still runs: one whose count a server has seen stay the same for `@stale` by its own clock was cut short, as
  by its server restarting, and the next backup takes its place, sending only what the cut-short one didn't. No
  server's clock is compared with another's, as none bounds how far they run apart: a clock that's fast or slow only
  has a backup taken over early or late, and then the one taken over finds it isn't the backup under way at its next
  transaction or `beat`, and stops. A backup's process runs where it began, so one whose server has started again since
  is cut short for sure, and the server it began on takes its place at once. Each blob read is kept in `listed` as
  it's sent, so the next one reads only what the cut-short one didn't either, and each page of the listing, once it's
  done, is kept as how far it got (`walked`), with what it adds to the backup's list kept among what the servers make
  again when it's missing (`Bucket.cache/1`): so the next one lists the bucket from where the cut-short one got to,
  and a backup finishes in about the time it takes uncut however often it's cut short. A timer has `due` called every
  few minutes while a backup is under way (`Database.timer/5`), so one cut short carries on within minutes, not at the
  next hour.

  A backup is made where it began. Its database's lease may move to another server meanwhile (a server restarting,
  or another that couldn't reach it): a call's transaction then has the server holding it make the whole call again,
  which for a backup is a second one beside this one, refused while this one beats. So once it's claimed, its
  transactions are never passed on, as a scheduled job's aren't (`forwarded`): one the lease moved away from is cut
  short where it is, and carries on from there on the server holding it.
  """
  alias Backups.Destination
  alias OneCore.Bucket
  import Backups, only: [transaction: 2, query: 3]

  # How many blobs are compared with the last backup's at once, which is as many as the bucket lists in a page, and how
  # many of those it has to read are read from the bucket before they're sent, and how many of them at once. Each is
  # read into a file, so it's the round trips that cost: a first backup reads every blob, and 8 at once read PTC's
  # about 780 a minute.
  @page 1000
  @together 32
  @reads 32
  # How many objects are sent to a destination at once, and how big one is, in bytes, that's kept when it's sent
  # rather than with the rest of the blobs read with it.
  @uploads 8
  @kept_at 8_000_000
  # How often a backup under way says it still is, and how long after it last did it's taken to have been cut short.
  @beat 15_000
  @stale 60_000
  # How much older than the backup that's pruning an object no backup holds has to be to be an orphan of a backup
  # that's over: one cut short sends no more within minutes (`@stale`), as its next transaction fails.
  @orphaned 3_600_000

  @doc "How long after its last `beat` a backup under way is taken to have been cut short, in milliseconds."
  def stale, do: @stale

  @doc """
  Backs up to each of `destinations` at once, each in a process of its own, so one that's slow or stuck holds up
  only its own, and gives what each one's `back_up/2` gave, or `{:failed, why}`, in their order. Each is waited for
  as long as it says it's under way, every `@beat`, and stopped once it hasn't for `@stale`, as its row of `runs` is
  then taken to have been cut short, which is kept as its problem.
  """
  def each(call, destinations) do
    {trace, state, waiting} = {OpenTelemetry.Ctx.get_current(), OneCore.Call.State.id(), self()}

    running =
      for destination <- destinations, into: %{} do
        task =
          Task.Supervisor.async_nolink(OneCore.Asks, fn ->
            OpenTelemetry.Ctx.attach(trace)
            OneCore.Call.State.follow(state)
            # Its beat tells `waiting` it's still under way (`beat/4`).
            Process.put(__MODULE__, waiting)

            try do
              back_up(call, destination)
            rescue
              failed -> {:failed, Exception.message(failed)}
            end
          end)

        {destination["id"], %{task: task, destination: destination, said: now()}}
      end

    made = waited(call, running, %{})
    for destination <- destinations, do: made[destination["id"]]
  end

  defp waited(_call, running, made) when running == %{}, do: made

  defp waited(call, running, made) do
    {quietest, quiet} = Enum.min_by(running, fn {_id, run} -> run.said end)
    refs = Map.new(running, fn {id, run} -> {run.task.ref, id} end)

    receive do
      {__MODULE__, :beat, id} when is_map_key(running, id) ->
        waited(call, put_in(running[id].said, now()), made)

      {ref, result} when is_map_key(refs, ref) ->
        Process.demonitor(ref, [:flush])
        waited(call, Map.delete(running, refs[ref]), Map.put(made, refs[ref], result))

      {:DOWN, ref, :process, _pid, why} when is_map_key(refs, ref) ->
        waited(call, Map.delete(running, refs[ref]), Map.put(made, refs[ref], {:failed, Exception.format_exit(why)}))
    after
      max(quiet.said + @stale - now(), 0) ->
        Task.shutdown(quiet.task, :brutal_kill)

        text =
          "It said nothing for #{div(@stale, 60_000)} minutes, where a backup under way says so every " <>
            "#{div(@beat, 1000)} seconds, so it was stopped. The next one carries on from where it was."

        transaction(call, fn db ->
          query(db, "insert or replace into problems (destination, at, kind, text) values (?, ?, 'backup', ?)", [
            quietest,
            System.os_time(:millisecond),
            text
          ])
        end)

        waited(call, Map.delete(running, quietest), Map.put(made, quietest, {:failed, "Couldn't back up to #{quiet.destination["name"]}: #{text}"}))
    end
  end

  defp now, do: System.monotonic_time(:millisecond)

  @doc """
  Backs up to `destination` now, and says what was sent and how long it took, or `:running` when a backup there is
  under way already. A failure is kept as its problem.
  """
  def back_up(call, destination, here \\ here()) do
    began = System.os_time(:millisecond)

    # Its keys are read, and its timer set, before it's claimed: either may have the server that can do it make the
    # whole call, and nothing's been done yet.
    OneCore.Call.stage(call, "Opening #{destination["name"]}")
    opened = failing(call, destination, began, fn -> Destination.open(call, destination) end)
    OneCore.Call.app(call, "database").timer(call, "due", %{}, div(began + @stale, 1000) + 60, div(@stale, 1000))

    seen = System.monotonic_time(:millisecond)
    started = transaction(call, &claim(&1, destination["id"], call.server, here, began, seen))
    if started, do: run(%{call | forwarded: true}, opened, began), else: :running
  end

  @doc """
  Where a backup begun now runs: this run of this server (`boot`), from when it started, and the process making the
  call, which is the backup's; and `gone?`, whether a backup that began on this server, as a row of `runs` says where,
  is gone: one that began in another run of it was cut short when that one ended, and one whose process ended, as a
  call cancelled, was cut short too.
  """
  def here do
    boot = "#{System.pid()}-#{:erlang.system_info(:start_time) + :erlang.time_offset()}"
    process = self()

    %{
      boot: boot,
      process: List.to_string(:erlang.pid_to_list(process)),
      gone?: fn run -> run["boot"] != boot or not (is_binary(run["process"]) and Process.alive?(:erlang.list_to_pid(String.to_charlist(run["process"])))) end
    }
  end

  @doc """
  In a transaction, claims the destination `id` for the backup that began `at` on `server`, where `here` says
  (`here/0`), where none is under way, or the one that is began on this server and is gone, or was seen by this server
  not to count a beat (`beaten/3`) for `@stale`, by this server's own monotonic clock, which says `seen`, since this
  server started: otherwise it notes how many it has counted when, and says no.
  """
  def claim(db, id, server, here, at, seen) do
    %{boot: boot} = here

    case query(db, "select beats, server, boot, process from runs where destination = ?", [id]) do
      [] ->
        query(db, "insert into runs (destination, server, boot, process, at, beat, beats) values (?, ?, ?, ?, ?, ?, 0)", [id, server, boot, here.process, at, at])
        true

      [run] ->
        if run["server"] == server and here.gone?.(run), do: took(db, id, server, here, at), else: watch(db, id, server, here, at, seen, run["beats"])
    end
  end

  # Takes over the backup under way, whose beats are `beats`, if this server has seen that count stay the same for
  # `@stale` by its own clock, or notes how many it has seen when.
  defp watch(db, id, server, here, at, seen, beats) do
    case query(db, "select beats, at from watched where destination = ? and server = ? and boot = ?", [id, server, here.boot]) do
      [%{"beats" => ^beats, "at" => since}] when seen - since >= @stale ->
        took(db, id, server, here, at)

      [%{"beats" => ^beats}] ->
        false

      _ ->
        query(db, "insert or replace into watched (destination, server, boot, beats, at) values (?, ?, ?, ?, ?)", [id, server, here.boot, beats, seen])
        false
    end
  end

  defp took(db, id, server, here, at) do
    query(db, "update runs set server = ?, boot = ?, process = ?, at = ?, beat = ?, beats = 0 where destination = ?", [server, here.boot, here.process, at, at, id])
    query(db, "delete from watched where destination = ?", [id])
    true
  end

  # Does `fun`, and keeps what it raised as the destination's problem, raising it again.
  defp failing(call, destination, began, fun) do
    fun.()
  rescue
    failed ->
      text = Exception.message(failed)

      transaction(call, fn db ->
        query(db, "insert or replace into problems (destination, at, kind, text) values (?, ?, 'backup', ?)", [destination["id"], began, text])
      end)

      OneCore.Call.changed(call)
      reraise "Couldn't back up to #{destination["name"]}: #{text}", __STACKTRACE__
  end

  # `call` is passed on to no other server (`@moduledoc`).
  defp run(call, %{destination: destination} = opened, began) do
    id = destination["id"]
    OneCore.Call.changed(call)
    told = Process.get(__MODULE__)
    beat = spawn_link(fn -> beat(call, id, began, told) end)

    folder = Path.join(System.tmp_dir!(), "backups-" <> Base.encode16(:crypto.strong_rand_bytes(8), case: :lower))

    try do
      File.mkdir_p!(folder)
      previous = previous(call, opened, id, Path.join(folder, "previous"))
      changing = changing(call)

      # The logs and snapshots are read last, once everything else is (`@moduledoc`): they're listed again, for their own pass.
      log? = &(&1 =~ ~r{/(log|snapshot)/\d+$})
      other = walk(call, opened, began, previous, "other", &(not log?.(&1)), %{listed: 0, sent: 0, sent_bytes: 0, began: began})
      log = walk(call, opened, began, previous, "log", log?, other)

      # What an app was changing as it began, or is as it ends, may be held in part, so it's left out.
      changing = changing ++ changing(call)
      list = Path.join(folder, "list")
      {blobs, bytes} = write_list(call, id, list, began, other.parts ++ log.parts, changing)

      name = String.pad_leading(Integer.to_string(began), 16, "0")
      Destination.put_file(opened, "backups/" <> name, list)
      # From when the first of the backups that carried on from each other began.
      took = System.os_time(:millisecond) - log.began
      {sent, sent_bytes} = {log.sent, log.sent_bytes}

      transaction(call, fn db ->
        claimed!(db, id, began)

        query(
          db,
          "insert into backups (destination, name, at, took, blobs, bytes, sent, sent_bytes, stored, digest) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          [destination["id"], name, began, took, blobs, bytes, sent, sent_bytes, File.stat!(list).size, digest_file(list)]
        )

        for table <- ~w(problems listed walked), do: query(db, "delete from #{table} where destination = ?", [id])
      end)

      # What the walks kept of the list, the cut-short ones' too.
      for key <- Bucket.list(parts(id)), do: Bucket.remove(key)

      # The run holds `runs` until it has pruned, as restic holds its lock: a backup started meanwhile would send
      # objects that no backup in `backups` holds yet, which pruning removes.
      {gone, orphans} = prune(call, opened, destination, folder, began)
      transaction(call, &query(&1, "delete from runs where destination = ?", [id]))
      OneCore.Call.changed(call)

      %{
        destination: destination["name"],
        name: name,
        at: began,
        took: took,
        blobs: blobs,
        bytes: bytes,
        sent: sent,
        sent_bytes: sent_bytes,
        gone: gone,
        orphans: orphans
      }
    rescue
      failed ->
        text = Exception.message(failed)

        # Kept where it can be: where the lease has moved meanwhile, the next backup takes this one's place as for
        # one cut short.
        moved(fn ->
          transaction(call, fn db ->
            query(db, "insert or replace into problems (destination, at, kind, text) values (?, ?, 'backup', ?)", [
              destination["id"],
              began,
              text
            ])

            query(db, "delete from runs where destination = ? and at = ?", [id, began])
          end)
        end)

        # A call that fails tells no app that anything changed, as one that succeeds does once it's over.
        OneCore.Call.changed(call)
        reraise "Couldn't back up to #{destination["name"]}: #{text}", __STACKTRACE__
    catch
      :throw, {OneCore.Call, :forwarding_loop} ->
        OneCore.Call.changed(call)

        raise "The backup to #{destination["name"]} was cut short: its database moved to another server. It carries " <>
                "on from where it stopped within #{div(2 * @stale, 60_000)} minutes."
    after
      Process.unlink(beat)
      Process.exit(beat, :kill)
      File.rm_rf(folder)
    end
  end

  # What the apps that hook `changing` may be changing now (`Backups.offers/0`). One that can't say fails the backup,
  # which can't know what of the bucket it would hold in part.
  defp changing(call) do
    {:ok, parts, failed} = OneCore.Hooks.collect("backups.changing", %{}, {call.actor, call.subject})

    if failed != %{},
      do: raise("These couldn't say what they're changing: #{Enum.map_join(failed, ", ", fn {app, why} -> "#{app} (#{why})" end)}.")

    parts |> Map.values() |> List.flatten()
  end

  # Runs `fun`, a transaction of the run's, unless the database's lease has moved to another server.
  defp moved(fun) do
    fun.()
  catch
    :throw, {OneCore.Call, :forwarding_loop} -> :moved
  end

  @doc """
  In a transaction, says the backup to `id` that began `at` is still under way, or raises where another took its
  place: its process then stops, as it's linked to it.
  """
  def beaten(db, id, at) do
    claimed!(db, id, at)
    query(db, "update runs set beat = ?, beats = beats + 1 where destination = ? and at = ?", [System.os_time(:millisecond), id, at])
  end

  # Raises if the backup that began `at` is no longer the one under way at destination `id`: it was taken to have
  # been cut short, and another took its place.
  defp claimed!(db, id, at) do
    if query(db, "select 1 from runs where destination = ? and at = ?", [id, at]) == [],
      do: raise("Another backup took its place, as one server saw it say nothing for #{div(@stale, 60_000)} minutes.")
  end

  # Says the backup to `id` that began `at` is still under way, every `@beat`, for as long as the backup's process
  # runs: it's linked to it, so it ends with it, however that ends. It stops saying so once the database has moved
  # to another server, and the backup finds that out at its next transaction. Each time, it tells `told` too, the
  # process waiting for it, if any (`each/2`).
  defp beat(call, id, at, told) do
    receive do
    after
      @beat ->
        said =
          moved(fn ->
            transaction(call, &beaten(&1, id, at))
          end)

        if said != :moved do
          if told, do: send(told, {__MODULE__, :beat, id})
          beat(call, id, at, told)
        end
    end
  end

  # The last backup's list of blobs read back into the file at `path`, or `nil` where there's been none: what it held of
  # each blob by its key and tag.
  defp previous(call, opened, id, path) do
    case transaction(call, &query(&1, "select name, digest from backups where destination = ? order by at desc limit 1", [id])) do
      [] -> nil
      [last] -> fetch(opened, last, path)
    end
  end

  # A backup's list of blobs, read back into the file at `path` as it was sent, by its digest, or raises.
  defp fetch(opened, %{"name" => name, "digest" => digest}, path) do
    Destination.get_file(opened, "backups/" <> name, path) ||
      raise "#{opened.destination["name"]} doesn't have backup #{name}'s list of blobs"

    if digest_file(path) != digest,
      do: raise("#{opened.destination["name"]} doesn't have backup #{name}'s list of blobs as it was sent")

    path
  end

  # Lists the bucket's blobs that `phase` says are this pass's, a page at a time as the bucket gives them, in its order,
  # from after the last page a backup cut short got through, and reads from the last backup's list at `previous`
  # alongside, in the same order, what it held of each by its key and tag, as a merge of two sorted lists does. A list
  # made by a backup holds its blobs in the order the bucket gave them, so each is found as it's reached; one that isn't
  # in that order only has what it holds out of it read again. What the destination doesn't have is read from the
  # bucket and sent, a few at once. What each page adds to the list, a line of JSON a blob, is kept in the bucket among
  # what's made again when it's missing, and the page as done, by its last key, in `walked`, as the backup that `began`
  # then while it's the one under way. A blob removed since it was listed isn't there to back up. Gives `state` with
  # how many blobs were listed and sent, bytes sent, when the first backup that got this far began, and the parts of
  # the list in order.
  defp walk(call, opened, began, previous, pass, phase, state) do
    id = opened.destination["id"]
    walked = transaction(call, &query(&1, "select * from walked where destination = ? and pass = ? order by last", [id, pass]))

    {start, state} =
      case List.last(walked) do
        nil -> {nil, state}
        last -> {last["last"], %{listed: last["listed"], sent: last["sent"], sent_bytes: last["sent_bytes"], began: last["began"]}}
      end

    cursor = %{list: previous && Backups.List.open(previous), head: if(previous, do: nil, else: :done)}

    try do
      {_cursor, state, parts} =
        Bucket.stream_tagged("", start)
        |> Stream.reject(&(&1 == []))
        |> Enum.reduce({cursor, state, for(%{"part" => part} <- Enum.reverse(walked), part, do: part)}, fn listed, {cursor, state, parts} ->
          page = for {key, _tag} = blob <- listed, phase.(key) and not String.starts_with?(key, Bucket.cache("")), do: blob
          {entries, sent, cursor} = if page == [], do: {[], [], cursor}, else: back_up_page(call, opened, began, page, cursor, phase, state)
          state = %{state | listed: state.listed + length(entries), sent: state.sent + length(sent), sent_bytes: state.sent_bytes + Enum.sum_by(sent, & &1.stored)}

          {last, _tag} = List.last(listed)

          # Named by the backup that made it and the page, which no other backup makes.
          part =
            if entries != [] do
              part = parts(id) <> "#{began}-#{pass}-" <> Base.encode16(:crypto.hash(:sha256, last), case: :lower)
              :ok = Bucket.write(part, Enum.map(entries, &[JSON.encode!(&1), ?\n]) |> IO.iodata_to_binary())
              part
            end

          transaction(call, fn db ->
            claimed!(db, id, began)

            query(db, "insert into walked (destination, pass, last, part, listed, sent, sent_bytes, began) values (?, ?, ?, ?, ?, ?, ?, ?)", [
              id,
              pass,
              last,
              part,
              state.listed,
              state.sent,
              state.sent_bytes,
              state.began
            ])
          end)

          {cursor, state, if(part, do: [part | parts], else: parts)}
        end)

      Map.put(state, :parts, Enum.reverse(parts))
    after
      if cursor.list, do: Backups.List.close(cursor.list)
    end
  end

  # Backs up the blobs of `page`: those with the same tag as the last backup or a backup cut short (`kept/4`) aren't
  # read again. Gives the page's blobs as the list holds them, by key, the objects sent, and the cursor after them.
  defp back_up_page(call, opened, began, page, cursor, phase, state) do
    {matched, cursor} = matched(cursor, page, phase)
    kept = kept(call, opened.destination["id"], page, matched)
    changed = for {key, _tag} <- page, not is_map_key(kept, key), do: key

    {read, sent} =
      changed
      |> Enum.chunk_every(@together)
      |> Enum.reduce({[], []}, fn keys, {read, sent} ->
        OneCore.Call.stage(call, "Backing up to #{opened.destination["name"]}: #{state.listed + length(read)} blobs listed")
        {entries, new} = read(call, opened, began, keys)
        {entries ++ read, new ++ sent}
      end)

    {Enum.sort_by(Map.values(kept) ++ read, & &1.key), sent, cursor}
  end

  # Where the parts of the list of the backup under way to `id` are kept.
  defp parts(id), do: Bucket.cache("backups/#{id}/")

  # Of the last backup's blobs, those of `page`'s keys, as `cursor` reaches them, and the cursor after them.
  defp matched(cursor, page, phase) do
    Enum.map_reduce(page, cursor, fn {key, _tag}, cursor ->
      {found, cursor} = reach(cursor, key, phase)
      {{key, found}, cursor}
    end)
    |> then(fn {found, cursor} -> {for({key, blob} <- found, blob, into: %{}, do: {key, blob}), cursor} end)
  end

  defp reach(%{head: nil, list: list} = cursor, key, phase) do
    case Backups.List.next(list) do
      nil -> reach(%{cursor | head: :done}, key, phase)
      {blob, list} -> reach(%{cursor | list: list, head: if(phase.(blob["key"]), do: blob)}, key, phase)
    end
  end

  defp reach(%{head: :done} = cursor, _key, _phase), do: {nil, cursor}

  defp reach(%{head: %{"key" => head} = blob} = cursor, key, phase) do
    cond do
      head < key -> reach(%{cursor | head: nil}, key, phase)
      head == key -> {blob, %{cursor | head: nil}}
      true -> {nil, cursor}
    end
  end

  # Of the blobs of `page`, those with the same tag as the last backup, or a backup cut short, read them, where what
  # it was sent as is still there: by their key.
  defp kept(call, id, page, matched) do
    transaction(call, fn db ->
      listed =
        for row <- query(db, "select key, tag, object, size, sha256 from listed where destination = ? and key in (#{marks(page)})", [id | Enum.map(page, &elem(&1, 0))]),
            into: %{},
            do: {row["key"], row}

      tags = Map.new(page)
      found = for {key, blob} <- Map.merge(matched, listed), blob["tag"] == tags[key], do: blob

      there =
        if found == [],
          do: MapSet.new(),
          else:
            for(
              row <- query(db, "select object, sha256 from objects where destination = ? and object in (#{marks(found)})", [id | Enum.map(found, & &1["object"])]),
              into: MapSet.new(),
              do: {row["object"], row["sha256"]}
            )

      for %{"key" => key, "tag" => tag, "object" => object, "size" => size, "sha256" => sha256} <- found,
          {object, sha256} in there,
          into: %{},
          do: {key, %{key: key, tag: tag, object: object, size: size, sha256: sha256}}
    end)
  end

  defp marks(items), do: Enum.map_join(items, ",", fn _ -> "?" end)

  # Reads each of `keys` from the bucket, hashes it and sends what the destination doesn't have: the blobs read, and
  # the objects sent. Each is read into a file of its own, hashed there and sent from there, so a backup holds a little
  # of each at a time, however large the blobs. What was sent and read is kept as it's sent, so a backup cut short, as
  # by its server restarting, sends and reads none of it again.
  defp read(call, opened, began, keys) do
    id = opened.destination["id"]
    folder = Path.join(System.tmp_dir!(), "backups-" <> Base.encode16(:crypto.strong_rand_bytes(8), case: :lower))
    File.mkdir_p!(folder)

    try do
      files = for {key, {:ok, tag, file}} <- Enum.zip(keys, downloaded(keys, folder)), do: {key, tag, file, File.stat!(file).size, digest_file(file)}

      known =
        transaction(call, fn db ->
          for row <- query(db, "select sha256, object from objects where destination = ? and sha256 in (#{marks(files)})", [id | Enum.map(files, &elem(&1, 4))]),
              into: %{},
              do: {row["sha256"], row["object"]}
        end)

      {read, new, _known} =
        Enum.reduce(files, {[], [], known}, fn {key, tag, file, size, sha256}, {read, new, known} ->
          {object, new, known} =
            case known do
              %{^sha256 => object} ->
                {object, new, known}

              _ ->
                object = Base.encode16(:crypto.strong_rand_bytes(16), case: :lower)
                {object, [{object, file, size, sha256} | new], Map.put(known, sha256, object)}
            end

          {[%{key: key, tag: tag, object: object, size: size, sha256: sha256} | read], new, known}
        end)

      new = upload(call, opened, Enum.reverse(new))

      transaction(call, fn db ->
        claimed!(db, id, began)
        keep(db, id, new)

        for blob <- read do
          query(db, "insert or replace into listed (destination, key, tag, object, size, sha256) values (?, ?, ?, ?, ?, ?)", [
            id,
            blob.key,
            blob.tag,
            blob.object,
            blob.size,
            blob.sha256
          ])
        end
      end)

      {read, new}
    after
      File.rm_rf(folder)
    end
  end

  # Writes the list of blobs of the backup that `began` at `path`, as JSON as `one restore` reads it, from the lines of
  # JSON in each of `parts`, read from the bucket, leaving out the blobs under `changing`. Gives how many blobs it holds
  # and their bytes. A part that's gone, as what's made again when it's missing may be, has the next backup to `id`
  # list the bucket again from the start.
  defp write_list(call, id, path, began, parts, changing) do
    File.open!(path, [:write, :binary], fn out ->
      IO.binwrite(out, ~s({"at":#{began},"blobs":[))

      {blobs, bytes} =
        parts
        |> Stream.flat_map(fn part ->
          case Bucket.read(part) do
            {:ok, lines, _tag} ->
              String.split(lines, "\n", trim: true)

            :absent ->
              transaction(call, &query(&1, "delete from walked where destination = ?", [id]))
              raise "Part of the backup's list was removed from the bucket, so the next backup lists the bucket again."
          end
        end)
        |> Stream.map(&{&1, JSON.decode!(&1)})
        |> Stream.reject(fn {_line, %{"key" => key}} -> String.starts_with?(key, changing) end)
        |> Enum.reduce({0, 0}, fn {line, %{"size" => size}}, {blobs, bytes} ->
          IO.binwrite(out, [if(blobs > 0, do: ",", else: ""), line])
          {blobs + 1, bytes + size}
        end)

      IO.binwrite(out, "]}")
      {blobs, bytes}
    end)
  end

  # Reads each of `keys` from the bucket into a file in `folder`, `@reads` at once: `{:ok, tag, file}`, or `:absent`
  # for one removed since it was listed. One that couldn't be read is raised as it would be alone.
  defp downloaded(keys, folder) do
    read = fn key ->
      file = Path.join(folder, Base.encode16(:crypto.hash(:sha256, key), case: :lower))

      try do
        {:read, with({:ok, tag} <- Bucket.download_file(key, file), do: {:ok, tag, file})}
      rescue
        error -> {:raised, error, __STACKTRACE__}
      end
    end

    for {:ok, outcome} <- Task.async_stream(keys, read, max_concurrency: @reads, timeout: :infinity) do
      case outcome do
        {:read, read} -> read
        {:raised, error, stacktrace} -> reraise error, stacktrace
      end
    end
  end

  # Sends `objects`, a few at once, since each is a round trip to the destination that a small one is all of, and gives
  # what each is as a row of `objects`. One this big is kept as soon as it's sent, since sending it took long enough
  # to be cut short in the middle of the rest.
  defp upload(call, opened, objects) do
    id = opened.destination["id"]

    objects
    |> Task.async_stream(
      fn {object, file, size, sha256} ->
        try do
          Destination.put_file(opened, "objects/" <> object, file)
          {:ok, %{object: object, sha256: sha256, stored: size}}
        rescue
          failed -> {:error, Exception.message(failed)}
        end
      end,
      max_concurrency: @uploads,
      timeout: :infinity,
      ordered: false
    )
    |> Enum.map(fn
      {:ok, {:ok, sent}} ->
        if sent.stored >= @kept_at, do: transaction(call, &keep(&1, id, [sent]))
        sent

      {:ok, {:error, why}} ->
        raise why
    end)
  end

  defp keep(db, id, objects) do
    for object <- objects do
      query(db, "insert or ignore into objects (destination, object, sha256, stored) values (?, ?, ?, ?)", [
        id,
        object.object,
        object.sha256,
        object.stored
      ])
    end
  end

  # Removes the backups the rule doesn't keep, then the objects no backup kept holds, and those that no backup was
  # ever kept with: an object sent but not yet recorded when a backup was cut short (`@orphaned`). Gives how many
  # backups went and how many objects of neither kind were there. The objects are listed, and the ones recorded read, a
  # page at a time, so only the names of what's held are kept, which each kept backup's list is read for in turn.
  defp prune(call, opened, destination, folder, began) do
    id = destination["id"]
    backups = transaction(call, &query(&1, "select name, at from backups where destination = ? order by at desc", [id]))
    gone = backups -- retained(backups, System.os_time(:millisecond))

    for %{"name" => name} <- gone, do: Destination.remove(opened, "backups/" <> name)

    transaction(call, fn db ->
      for %{"name" => name} <- gone, do: query(db, "delete from backups where destination = ? and name = ?", [id, name])
    end)

    kept = transaction(call, &query(&1, "select name, digest from backups where destination = ?", [id]))

    held =
      Enum.reduce(kept, MapSet.new(), fn backup, held ->
        list = fetch(opened, backup, Path.join(folder, "held"))
        held = list |> Backups.List.stream() |> Enum.reduce(held, &MapSet.put(&2, &1["object"]))
        File.rm(list)
        held
      end)

    remove_unheld(call, opened, id, held, "")

    orphans =
      Destination.list(opened, "objects/")
      |> Stream.filter(fn {_name, modified} -> modified < began - @orphaned end)
      |> Stream.map(fn {"objects/" <> object, _modified} -> object end)
      |> Stream.chunk_every(@page)
      |> Enum.reduce(0, fn page, orphans ->
        recorded = transaction(call, &for(row <- query(&1, "select object from objects where destination = ? and object in (#{marks(page)})", [id | page]), into: MapSet.new(), do: row["object"]))
        orphaned = Enum.reject(page, &MapSet.member?(recorded, &1))
        for object <- orphaned, do: Destination.remove(opened, "objects/" <> object)
        orphans + length(orphaned)
      end)

    {length(gone), orphans}
  end

  # Removes the objects recorded after `after_object` that aren't in `held`, a page at a time, from the destination and
  # then from what's recorded.
  defp remove_unheld(call, opened, id, held, after_object) do
    case transaction(call, &query(&1, "select object from objects where destination = ? and object > ? order by object limit ?", [id, after_object, @page])) do
      [] ->
        :ok

      page ->
        unheld = for %{"object" => object} <- page, not MapSet.member?(held, object), do: object
        for object <- unheld, do: Destination.remove(opened, "objects/" <> object)

        transaction(call, fn db ->
          for object <- unheld, do: query(db, "delete from objects where destination = ? and object = ?", [id, object])
        end)

        remove_unheld(call, opened, id, held, List.last(page)["object"])
    end
  end

  @doc """
  The backups kept, of `backups` newest first, at `now`: every one for a day, then the newest of each day for a
  week, of each week for a month, and of each month for a year. The newest is always kept.
  """
  def retained([], _now), do: []

  def retained([latest | _] = backups, now) do
    day = 86_400_000

    {retained, _seen} =
      Enum.reduce(backups, {[], MapSet.new()}, fn %{"at" => at} = backup, {retained, seen} ->
        date = DateTime.to_date(DateTime.from_unix!(at, :millisecond))
        {year, week} = :calendar.iso_week_number(Date.to_erl(date))

        group =
          cond do
            now - at < day -> {:each, at}
            now - at < 7 * day -> {:day, date}
            now - at < 31 * day -> {:week, year, week}
            now - at < 365 * day -> {:month, date.year, date.month}
            true -> nil
          end

        if group && group not in seen, do: {[backup | retained], MapSet.put(seen, group)}, else: {retained, seen}
      end)

    Enum.uniq([latest | Enum.reverse(retained)])
  end

  @doc """
  Reads the newest backup at `destination` back whole, its list of blobs and every object it holds, and compares each
  with what was sent. Says what it read, how long it took, and which blobs aren't as they were sent.
  """
  def check(call, destination) do
    began = System.os_time(:millisecond)
    opened = Destination.open(call, destination)

    {backup, objects} =
      transaction(call, fn db ->
        {List.first(
           query(db, "select name, digest from backups where destination = ? order by at desc limit 1", [destination["id"]])
         ),
         Map.new(
           query(db, "select object, sha256 from objects where destination = ?", [destination["id"]]),
           &{&1["object"], &1["sha256"]}
         )}
      end)

    if backup,
      do: check(call, destination, opened, began, backup, objects),
      else: %{destination: destination["name"], backup: nil}
  end

  # How long a destination has to give back one object as a check reads it: the largest a blob is (64 MB, a message's
  # most) over a slow link. And how many it reads at once: most objects are small, so a check waits on each one's round
  # trip more than on bytes, and 8 at once took the personal network's 13 minutes and more, longer than its server ran
  # between releases.
  @reads_within 300_000
  @checks 32

  defp check(call, destination, opened, began, backup, objects) do
    %{"name" => name} = backup
    {listed_ok, blobs} =
      try do
        {true, listed(opened, backup)}
      rescue
        _not_as_sent -> {false, []}
      end

    held = blobs |> Enum.map(& &1["object"]) |> Enum.uniq()

    # What an earlier check of this backup, cut short, read is kept (`checked`), so this one reads only the rest, and
    # its time counts from when the first began.
    id = destination["id"]

    done =
      transaction(call, fn db ->
        query(db, "delete from checked where destination = ? and backup != ?", [id, name])
        query(db, "select object, bytes, digest, began from checked where destination = ?", [id])
      end)

    began = Enum.min([began | Enum.map(done, & &1["began"])])
    already = MapSet.new(done, & &1["object"])

    # Each object is hashed as it's read and let go, so a check holds a few objects at a time, however large the
    # backup, and what it read is kept a few hundred objects at a time. One the destination doesn't give back in
    # time, as a machine that's there but stuck, fails the check, saying so: what it couldn't read isn't known to be
    # wrong.
    read =
      held
      |> Enum.reject(&(&1 in already))
      |> Task.async_stream(&read_back(opened, &1), max_concurrency: @checks, timeout: @reads_within, on_timeout: :kill_task, zip_input_on_exit: true)
      |> Stream.map(fn
        {:ok, read} -> read
        {:exit, {object, :timeout}} -> raise "#{destination["name"]} didn't give back #{object} within #{div(@reads_within, 60_000)} minutes"
      end)
      |> Stream.chunk_every(500)
      |> Enum.flat_map(fn reads ->
        transaction(call, fn db ->
          for {object, bytes, digest} <- reads,
              do: query(db, "insert or replace into checked (destination, backup, object, bytes, digest, began) values (?, ?, ?, ?, ?, ?)", [id, name, object, bytes, digest, began])
        end)

        reads
      end)
      |> Enum.concat(Enum.map(done, &{&1["object"], &1["bytes"], &1["digest"]}))

    transaction(call, &query(&1, "delete from checked where destination = ?", [id]))

    wrong = for {object, _bytes, digest} <- read, digest != objects[object], into: MapSet.new(), do: object
    bytes = Enum.sum_by(read, fn {_object, bytes, _digest} -> bytes end)
    took = System.os_time(:millisecond) - began
    message = "#{destination["name"]}: read back backup #{name}, #{length(held)} objects, #{size(bytes)}, in #{seconds(took)}."

    case {listed_ok, for(%{"key" => key, "object" => object} <- blobs, object in wrong, do: key)} do
      {true, []} ->
        %{destination: destination["name"], backup: name, objects: length(held), bytes: bytes, took: took}

      {listed_ok, keys} ->
        not_as_sent =
          if(listed_ok, do: "", else: " Its list of blobs isn't as it was sent.") <>
            if(keys == [],
              do: "",
              else: " Not as sent: #{Enum.join(Enum.take(keys, 10), ", ")}#{if length(keys) > 10, do: " and more"}."
            )

        # What isn't there as it was sent goes, and so does what's kept of it here, so the next backup sends it
        # again.
        for object <- wrong, do: Destination.remove(opened, "objects/" <> object)

        transaction(call, fn db ->
          for object <- wrong,
              do: query(db, "delete from objects where destination = ? and object = ?", [destination["id"], object])

          query(db, "insert or replace into problems (destination, at, kind, text) values (?, ?, 'check', ?)", [
            destination["id"],
            began,
            String.trim(not_as_sent) <> " The next backup sends it again."
          ])
        end)

        raise message <> not_as_sent
    end
  end

  # An object as it's read back: its name, its size, and its digest, or `nil` where it isn't there.
  defp read_back(opened, object) do
    case Destination.digest(opened, "objects/" <> object) do
      nil -> {object, 0, nil}
      {bytes, digest} -> {object, bytes, digest}
    end
  end

  @doc """
  Brings back what backup `backup` at `destination` holds under `blobs` that's gone from the bucket. Changes nothing
  that's there.
  """
  def restore(call, destination, backup, blobs) do
    began = System.os_time(:millisecond)
    opened = Destination.open(call, destination)

    name =
      backup ||
        with({name, _modified} <- opened |> Destination.list("backups/") |> Enum.to_list() |> List.last(), do: name) ||
        raise("#{destination["name"]} has no backup yet.")

    name = String.replace_prefix(name, "backups/", "")
    listed = Destination.get(opened, "backups/" <> name) || raise "#{destination["name"]} has no backup #{name}."

    {gone, there} =
      JSON.decode!(listed)["blobs"]
      |> Enum.filter(&String.starts_with?(&1["key"], blobs))
      |> Enum.split_with(&(Bucket.size(&1["key"]) == :absent))

    for blob <- gone do
      data = Destination.get(opened, "objects/" <> blob["object"]) || raise "#{blob["key"]} is missing from the backup."
      if digest(data) != blob["sha256"], do: raise("#{blob["key"]} isn't what was backed up: the backup was changed.")
      Bucket.write(blob["key"], data)
    end

    %{
      backup: name,
      restored: Enum.map(gone, & &1["key"]),
      bytes: Enum.sum_by(gone, & &1["size"]),
      there: length(there),
      took: System.os_time(:millisecond) - began
    }
  end

  # The blobs `backup` holds, as its list at the destination says, which is read back as it was sent, by its digest, or
  # raises.
  defp listed(opened, %{"name" => name, "digest" => digest}) do
    json = Destination.get(opened, "backups/" <> name) || ""

    if digest(json) != digest,
      do: raise("#{opened.destination["name"]} doesn't have backup #{name}'s list of blobs as it was sent")

    JSON.decode!(json)["blobs"]
  end

  defp digest(data), do: Base.encode16(:crypto.hash(:sha256, data), case: :lower)

  @doc "The SHA-256 digest of the file at `path`, hashed a part at a time."
  def digest_file(path) do
    path
    |> File.stream!(1_048_576)
    |> Enum.reduce(:crypto.hash_init(:sha256), &:crypto.hash_update(&2, &1))
    |> :crypto.hash_final()
    |> Base.encode16(case: :lower)
  end

  @doc false
  def size(bytes) when bytes < 1_000, do: "#{bytes} bytes"
  def size(bytes) when bytes < 1_000_000, do: "#{Float.round(bytes / 1.0e3, 1)} KB"
  def size(bytes) when bytes < 1_000_000_000, do: "#{Float.round(bytes / 1.0e6, 1)} MB"
  def size(bytes), do: "#{Float.round(bytes / 1.0e9, 2)} GB"

  defp seconds(ms) when ms < 1000, do: "#{ms} ms"
  defp seconds(ms), do: "#{Float.round(ms / 1000, 1)} s"
end
