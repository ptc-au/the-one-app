defmodule Backups.Run do
  @moduledoc """
  Backing up to a destination, checking what's there, and restoring from it into the running network.

  A backup lists the bucket with each blob's tag (`OneCore.Bucket.list_tagged/1`), and reads only the blobs whose tag
  isn't the one the last backup there had, as restic reads only files whose metadata changed: a blob with the same tag
  is the same blob. It sends each one the destination hasn't been sent before, by what's in it, as an object of its
  own: the blob as it is, under a random name. Then it sends the backup's list of blobs, named by when the backup
  began. What was sent is kept here, so the destination's objects are never read to know what's there; a backup's list
  is read back from there, by the digest kept here, when what it holds is needed.

  A database is a snapshot and a log after it, where a snapshot is written whole and then the ones before the
  newest two are removed, and the log is only ever added to (`Database.Log`). So the log is listed last, once the
  rest is read: every snapshot a backup holds has the log that follows it, and the backup holds the database as it
  was at some moment, whatever was written meanwhile.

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
  transaction or `beat`, and stops. Each blob read is kept in `listed` as it's sent, so
  the next one reads only what the cut-short one didn't either. A timer has `due` called every few minutes while a
  backup is under way (`Database.timer/5`), so one cut short carries on within minutes, not at the next hour.

  A backup is made where it began. Its database's lease may move to another server meanwhile (a server restarting,
  or another that couldn't reach it): a call's transaction then has the server holding it make the whole call again,
  which for a backup is a second one beside this one, refused while this one beats. So once it's claimed, its
  transactions are never passed on, as a scheduled job's aren't (`forwarded`): one the lease moved away from is cut
  short where it is, and carries on from there on the server holding it.
  """
  alias Backups.Destination
  alias OneCore.Bucket
  import Backups, only: [transaction: 2, query: 3]

  # How many blobs are read from the bucket before they're sent, and how many of them at once.
  @together 32
  @reads 8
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
  def back_up(call, destination) do
    began = System.os_time(:millisecond)

    # Its keys are read, and its timer set, before it's claimed: either may have the server that can do it make the
    # whole call, and nothing's been done yet.
    OneCore.Call.stage(call, "Opening #{destination["name"]}")
    opened = failing(call, destination, began, fn -> Destination.open(call, destination) end)
    OneCore.Call.app(call, "database").timer(call, "due", %{}, div(began + @stale, 1000) + 60, div(@stale, 1000))

    seen = System.monotonic_time(:millisecond)
    started = transaction(call, &claim(&1, destination["id"], call.server, began, seen))
    if started, do: run(%{call | forwarded: true}, opened, began), else: :running
  end

  @doc """
  In a transaction, claims the destination `id` for the backup that began `at` on `server`, where none is under way,
  or the one that is was seen by this server not to count a beat (`beaten/3`) for `@stale`, by this server's own
  monotonic clock, which says `seen`, since this server started: otherwise it notes how many it has counted when, and
  says no.
  """
  def claim(db, id, server, at, seen) do
    boot = System.pid()

    case query(db, "select beats from runs where destination = ?", [id]) do
      [] ->
        query(db, "insert into runs (destination, server, at, beat, beats) values (?, ?, ?, ?, 0)", [id, server, at, at])
        true

      [%{"beats" => beats}] ->
        case query(db, "select beats, at from watched where destination = ? and server = ? and boot = ?", [id, server, boot]) do
          [%{"beats" => ^beats, "at" => since}] when seen - since >= @stale ->
            query(db, "update runs set server = ?, at = ?, beat = ?, beats = 0 where destination = ?", [server, at, at, id])
            query(db, "delete from watched where destination = ?", [id])
            true

          [%{"beats" => ^beats}] ->
            false

          _ ->
            query(db, "insert or replace into watched (destination, server, boot, beats, at) values (?, ?, ?, ?, ?)", [id, server, boot, beats, seen])
            false
        end
    end
  end

  # Does `fun`, and keeps what it raised as the destination's problem, raising it again. A call already passed on to
  # the server holding Backups' database, as a scheduled backup's is made there, is passed on no further, so one that
  # needs another server, as one whose keys are in a Vault only another opens, fails here too.
  defp failing(call, destination, began, fun) do
    try do
      fun.()
    catch
      :throw, {OneCore.Call, :forwarding_loop} ->
        raise "Its keys couldn't be read on #{OneCore.Servers.name(call.server) || "this server"}, which holds Backups' " <>
                "database: the network's Vault, which holds them, opens only on another server. Choose the servers " <>
                "that open it in Vault › Security."
    end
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

    try do
      {known, last, kept} =
        transaction(call, fn db ->
          {Map.new(
             query(db, "select sha256, object from objects where destination = ?", [destination["id"]]),
             &{&1["sha256"], &1["object"]}
           ),
           query(db, "select name, digest from backups where destination = ? order by at desc limit 1", [destination["id"]]),
           query(db, "select key, tag, object, size, sha256 from listed where destination = ?", [destination["id"]])}
        end)

      # What the last backup there held of each blob by its key and tag, and what a backup cut short read since,
      # where what it was sent as is still there.
      unchanged =
        for %{"key" => key, "tag" => tag, "sha256" => sha256} = blob <- Enum.flat_map(last, &listed(opened, &1)) ++ kept,
            known[sha256] == blob["object"],
            into: %{},
            do: {{key, tag}, %{key: key, tag: tag, object: blob["object"], size: blob["size"], sha256: sha256}}

      changing = changing(call)

      # The log is read last, once everything else is (`@moduledoc`).
      log? = &(elem(&1, 0) =~ ~r{/log/\d+$})
      {listed, sent} = copy(call, opened, began, Enum.reject(Bucket.list_tagged(""), log?), {known, unchanged}, {[], []})

      {listed, sent} =
        copy(
          call,
          opened,
          began,
          Enum.filter(Bucket.list_tagged(""), log?),
          {Map.merge(known, Map.new(sent, &{&1.sha256, &1.object})), unchanged},
          {listed, sent}
        )

      # What an app was changing as it began, or is as it ends, may be held in part, so it's left out.
      changing = changing ++ changing(call)
      listed = listed |> Enum.reject(&String.starts_with?(&1.key, changing)) |> Enum.reverse()

      name = String.pad_leading(Integer.to_string(began), 16, "0")
      json = JSON.encode!(%{at: began, blobs: listed})
      Destination.put(opened, "backups/" <> name, json)
      took = System.os_time(:millisecond) - began
      bytes = Enum.sum_by(listed, & &1.size)
      sent_bytes = Enum.sum_by(sent, & &1.stored)

      transaction(call, fn db ->
        claimed!(db, id, began)

        query(
          db,
          "insert into backups (destination, name, at, took, blobs, bytes, sent, sent_bytes, stored, digest) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          [
            destination["id"],
            name,
            began,
            took,
            length(listed),
            bytes,
            length(sent),
            sent_bytes,
            byte_size(json),
            digest(json)
          ]
        )

        for table <- ~w(problems listed), do: query(db, "delete from #{table} where destination = ?", [id])
      end)

      # The run holds `runs` until it has pruned, as restic holds its lock: a backup started meanwhile would send
      # objects that no backup in `backups` holds yet, which pruning removes.
      {gone, orphans} = prune(call, opened, destination, began)
      transaction(call, &query(&1, "delete from runs where destination = ?", [id]))
      OneCore.Call.changed(call)

      %{
        destination: destination["name"],
        name: name,
        at: began,
        took: took,
        blobs: length(listed),
        bytes: bytes,
        sent: length(sent),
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

  # Reads the blobs `tagged` from the bucket that aren't `unchanged` since the last backup, a few at once, and sends
  # what the destination doesn't have: the blobs listed, and the objects sent, as the backup that `began` then while
  # it's the one under way. A blob removed since it was listed isn't there to back up. Each is read into a file of its
  # own, hashed there and sent from there, so a backup holds a little of each at a time, however large the blobs.
  defp copy(call, opened, began, tagged, {known, unchanged}, {listed, sent}) do
    {kept, changed} = Enum.split_with(tagged, &is_map_key(unchanged, &1))
    listed = Enum.reduce(kept, listed, &[unchanged[&1] | &2])
    id = opened.destination["id"]

    changed
    |> Enum.map(&elem(&1, 0))
    |> Enum.chunk_every(@together)
    |> Enum.reduce({listed, sent, known}, fn keys, {listed, sent, known} ->
      OneCore.Call.stage(call, "Backing up to #{opened.destination["name"]}: #{length(listed)} blobs listed")
      folder = Path.join(System.tmp_dir!(), "backups-" <> Base.encode16(:crypto.strong_rand_bytes(8), case: :lower))
      File.mkdir_p!(folder)

      try do
        {read, new, known} =
          for {key, {:ok, tag, file}} <- Enum.zip(keys, downloaded(keys, folder)), reduce: {[], [], known} do
            {read, new, known} ->
              {size, sha256} = {File.stat!(file).size, digest_file(file)}

              {object, new, known} =
                case known do
                  %{^sha256 => object} ->
                    {object, new, known}

                  _ ->
                    object = Base.encode16(:crypto.strong_rand_bytes(16), case: :lower)
                    {object, [{object, file, size, sha256} | new], Map.put(known, sha256, object)}
                end

              {[%{key: key, tag: tag, object: object, size: size, sha256: sha256} | read], new, known}
          end

        new = upload(call, opened, Enum.reverse(new))

        # What was sent and read is kept as it's sent, so a backup cut short, as by its server restarting, sends and
        # reads none of it again.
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

        {read ++ listed, new ++ sent, known}
      after
        File.rm_rf(folder)
      end
    end)
    |> then(fn {listed, sent, _known} -> {listed, sent} end)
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
          {:ok, %{object: object, sha256: sha256, stored: size, digest: sha256}}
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
      query(db, "insert or ignore into objects (destination, object, sha256, stored, digest) values (?, ?, ?, ?, ?)", [
        id,
        object.object,
        object.sha256,
        object.stored,
        object.digest
      ])
    end
  end

  # Removes the backups the rule doesn't keep, then the objects no backup kept holds, and those that no backup was
  # ever kept with: an object sent but not yet recorded when a backup was cut short (`@orphaned`). Gives how many
  # backups went and how many objects of neither kind were there.
  defp prune(call, opened, destination, began) do
    id = destination["id"]
    backups = transaction(call, &query(&1, "select name, at from backups where destination = ? order by at desc", [id]))
    gone = backups -- retained(backups, System.os_time(:millisecond))

    for %{"name" => name} <- gone, do: Destination.remove(opened, "backups/" <> name)

    transaction(call, fn db ->
      for %{"name" => name} <- gone, do: query(db, "delete from backups where destination = ? and name = ?", [id, name])
    end)

    # What's listed is read before what's recorded, so an object that's recorded after it's listed isn't an orphan.
    sent = Destination.list(opened, "objects/")

    {kept, recorded} =
      transaction(call, fn db ->
        {query(db, "select name, digest from backups where destination = ?", [id]),
         for(%{"object" => object} <- query(db, "select object from objects where destination = ?", [id]), into: MapSet.new(), do: object)}
      end)

    # Each kept backup's list is read and let go in turn, so a prune holds one at a time.
    held = Enum.reduce(kept, MapSet.new(), fn backup, held -> Enum.into(listed(opened, backup), held, & &1["object"]) end)

    unheld = MapSet.difference(recorded, held)

    orphans =
      for {"objects/" <> object, modified} <- sent, not MapSet.member?(recorded, object), modified < began - @orphaned, do: object

    for object <- Enum.concat(unheld, orphans), do: Destination.remove(opened, "objects/" <> object)

    transaction(call, fn db ->
      for object <- unheld, do: query(db, "delete from objects where destination = ? and object = ?", [id, object])
    end)

    {length(gone), length(orphans)}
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
           query(db, "select object, digest from objects where destination = ?", [destination["id"]]),
           &{&1["object"], &1["digest"]}
         )}
      end)

    if backup,
      do: check(call, destination, opened, began, backup, objects),
      else: %{destination: destination["name"], backup: nil}
  end

  # How long a destination has to give back one object as a check reads it: the largest a blob is (64 MB, a message's
  # most) over a slow link.
  @reads_within 300_000

  defp check(call, destination, opened, began, backup, objects) do
    %{"name" => name} = backup
    {listed_ok, blobs} =
      try do
        {true, listed(opened, backup)}
      rescue
        _not_as_sent -> {false, []}
      end

    held = blobs |> Enum.map(& &1["object"]) |> Enum.uniq()

    # Each object is hashed as it's read and let go, so a check holds a few objects at a time, however large the
    # backup. One the destination doesn't give back in time, as a machine that's there but stuck, fails the check,
    # saying so: what it couldn't read isn't known to be wrong.
    read =
      held
      |> Task.async_stream(&read_back(opened, &1), max_concurrency: 8, timeout: @reads_within, on_timeout: :kill_task, zip_input_on_exit: true)
      |> Enum.map(fn
        {:ok, read} -> read
        {:exit, {object, :timeout}} -> raise "#{destination["name"]} didn't give back #{object} within #{div(@reads_within, 60_000)} minutes"
      end)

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
        with({name, _modified} <- List.last(Destination.list(opened, "backups/")), do: name) ||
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
