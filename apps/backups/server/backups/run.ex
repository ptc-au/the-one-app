defmodule Backups.Run do
  @moduledoc """
  Backing up to the network's storage, checking what's there, and restoring from it into the running network.

  A backup leaves out what the network's servers make again when it's missing, as backups leave out a build cache:
  what's under `OneCore.Bucket.remade/0`. And it leaves out this app's own data, its record of the storage, which the
  storage holds itself (`recover/4`), as restic makes its cache of a repository's index again from the repository.

  A backup lists the bucket with each blob's tag (`OneCore.Bucket.stream_tagged/1`), a page at a time, and reads only
  the blobs whose tag isn't the one the last backup there had, as restic reads only files whose metadata changed: a
  blob with the same tag is the same blob. The last backup's list of blobs, which is kept in the storage, is read
  from its file as the bucket's pages are, in the order the bucket lists, as a merge of two sorted lists is, so a backup
  holds a page of each however many blobs there are. It sends each blob the storage hasn't been sent before, by
  what's in it, as an object of its own: the blob as it is, under a random name. Then it sends the backup's list of
  blobs, named by when the backup began. What was sent is kept here, so the storage's objects are listed only to find
  the ones nothing holds; a backup's list is read back from there, by the digest kept here, when what it holds is needed.

  A database is a snapshot and a log after it, where a snapshot is written whole and then the ones before the
  newest two are removed, and the log is only added to, its entries before the older snapshot being removed
  (`Database.Log`). So the logs and the snapshots are listed last, once the rest is read, each database's log before
  its snapshots, as their names sort: the snapshots a backup holds are the newest as the last of the backup began,
  and an entry gone from the log as it was listed was before the older of those, so the log it holds is whole from
  there on, and it holds the database as it was at some moment, whatever was written meanwhile.

  Old backups go by the rule `Backups` says, and with them the objects no backup kept holds any more, which `held`
  says with no backup's list read (`hold/3`), and the orphans: an object sent but not yet recorded when a backup was
  cut short or failed stays there, which no backup holds, until it's older than any backup that could still record it
  (`@orphaned`). Only then are the storage's objects listed to find them, once after each backup cut short or failed.

  A backup under way is a row of `runs`, written before anything is sent, so every app and agent sees it, and a second
  one, as the hourly job and Back Up Now at once, is refused. It goes when the backup is done
  or has failed, and a failure is kept as the problem. Its server counts in `beats` every 15 seconds
  that it still runs: one whose count a server has seen stay the same for `@stale` by its own clock was cut short, as
  by its server restarting, and the next backup takes its place, sending only what the cut-short one didn't. No
  server's clock is compared with another's, as none bounds how far they run apart: a clock that's fast or slow only
  has a backup taken over early or late, and then the one taken over finds it isn't the backup under way at its next
  transaction or `beat`, and stops. A backup's process runs where it began, so one whose server has started again since
  is cut short for sure, and the server it began on takes its place at once. What the walk of the listing gets through
  is kept in one transaction every `@flush` (`flush/5`), where one for each page of a thousand blobs was most of a
  bucket's writes (4 Dec): each blob read in `listed`, and how far the listing got (`walked`), with what the pages add
  to the backup's list kept among what the servers make again when it's missing (`Bucket.cache/1`). So the next one
  reads only what the cut-short one didn't either, and lists the bucket from where the cut-short one got to, and a
  backup finishes in about the time it takes uncut plus at most `@flush` of work for each time it's cut short. A timer
  has `due` called every
  minute while a backup is under way or has failed (`Database.timer/5`), so one cut short carries on, and one that
  failed is tried again, within minutes, not at the next hour.

  A backup is made where it began. Its database's lease may move to another server meanwhile (a server restarting,
  or another that couldn't reach it): a call's transaction then has the server holding it make the whole call again,
  which for a backup is a second one beside this one, refused while this one beats. So once it's claimed, its
  transactions are never passed on, as a scheduled job's aren't (`forwarded`): one the lease moved away from is cut
  short where it is, and carries on from there on the server holding it.
  """
  alias Backups.Destination
  alias OneCore.Bucket
  import Backups, only: [transaction: 2, query: 3]

  # What a message calls the storage backups go to.
  @storage "The network's storage"

  # How many blobs are compared with the last backup's at once, which is as many as the bucket lists in a page, all
  # read, sent and kept together, and how many of those it has to read are read from the bucket at once. Each is read
  # into a file, so it's the round trips that cost: a first backup reads every blob, 32 at a time, PTC's about 850 a
  # minute.
  @page 1000
  @reads 32
  # How many objects are sent to the storage at once, and how big one is, in bytes, that's kept when it's sent
  # rather than with the rest of the blobs read with it.
  @uploads 8
  @kept_at 8_000_000
  # How many objects that no backup holds are removed from the storage before they're removed from what's recorded.
  @forgotten 10_000
  # How often what a backup's walk got through is kept, in milliseconds, which is how much of its work one cut short loses.
  @flush 60_000
  # How often a backup under way says it still is, and how long after it last did it's taken to have been cut short.
  @beat 15_000
  @stale 60_000
  # How much older than the backup that's pruning an object no backup holds has to be to be an orphan of a backup
  # that's over: one cut short sends no more within minutes (`@stale`), as its next transaction fails.
  @orphaned 3_600_000

  @doc "How long after its last `beat` a backup under way is taken to have been cut short, in milliseconds."
  def stale, do: @stale

  @doc """
  Backs up now in a process of its own, so the call that waits for it can end without it, and gives what `back_up/2`
  gave, or `{:failed, why}`. It's waited for until it's done, as long as that takes: it says it's under way every
  `@beat` to the servers that look (`beat/2`), so whether it still is is for them to judge by that, not for this call: a server
  too busy to say so for a minute doesn't have the backup stopped, which lost the page it was on.
  """
  def now(call) do
    {trace, state} = {OpenTelemetry.Ctx.get_current(), OneCore.Call.State.id()}

    task =
      Task.Supervisor.async_nolink(OneCore.Asks, fn ->
        OpenTelemetry.Ctx.attach(trace)
        OneCore.Call.State.follow(state)

        try do
          back_up(call)
        rescue
          failed -> {:failed, Exception.message(failed)}
        end
      end)

    receive do
      {ref, result} when ref == task.ref ->
        Process.demonitor(ref, [:flush])
        result

      {:DOWN, ref, :process, _pid, why} when ref == task.ref ->
        {:failed, Exception.format_exit(why)}
    end
  end

  @doc """
  Backs up now, and says what was sent and how long it took, or `:running` when a backup is under way already. A
  failure is kept as the problem.
  """
  def back_up(call, here \\ here()) do
    began = System.os_time(:millisecond)

    # Its timer is set, and its keys read, before it's claimed: either may have the server that can do it make the
    # whole call, and nothing's been done yet. The timer is set first, so one that fails is tried again by it too
    # (`Backups.call/3` `due`).
    OneCore.Call.app(call, "database").timer(call, "due", %{}, div(began + @stale, 1000) + 60, div(@stale, 1000))
    OneCore.Call.stage(call, "Opening the network's storage")
    opened = failing(call, began, &Destination.open/0)

    seen = System.monotonic_time(:millisecond)

    # A backup taken over that had made its list already, as one cut short in pruning, is only pruned.
    {started, pruning} =
      transaction(call, fn db ->
        pruning = query(db, "select 1 from run where made = 1", []) != []
        {claim(db, call.server, here, began, seen), pruning}
      end)

    if started, do: run(%{call | forwarded: true}, opened, began, pruning), else: :running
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
  In a transaction, claims the storage for the backup that began `at` on `server`, where `here` says
  (`here/0`), where none is under way, or the one that is began on this server and is gone, or was seen by this server
  not to count a beat (`beaten/3`) for `@stale`, by this server's own monotonic clock, which says `seen`, since this
  server started: otherwise it notes how many it has counted when, and says no.
  """
  def claim(db, server, here, at, seen) do
    %{boot: boot} = here

    case query(db, "select beats, server, boot, process from run", []) do
      [] ->
        query(db, "insert into run (id, server, boot, process, at, beat, beats) values (1, ?, ?, ?, ?, ?, 0)", [server, boot, here.process, at, at])
        true

      [run] ->
        if run["server"] == server and here.gone?.(run), do: took(db, server, here, at), else: watch(db, server, here, at, seen, run["beats"])
    end
  end

  # Takes over the backup under way, whose beats are `beats`, if this server has seen that count stay the same for
  # `@stale` by its own clock, or notes how many it has seen when.
  defp watch(db, server, here, at, seen, beats) do
    case query(db, "select beats, at from watched where server = ? and boot = ?", [server, here.boot]) do
      [%{"beats" => ^beats, "at" => since}] when seen - since >= @stale ->
        took(db, server, here, at)

      [%{"beats" => ^beats}] ->
        false

      _ ->
        query(db, "insert or replace into watched (server, boot, beats, at) values (?, ?, ?, ?)", [server, here.boot, beats, seen])
        false
    end
  end

  defp took(db, server, here, at) do
    query(db, "update run set server = ?, boot = ?, process = ?, at = ?, beat = ?, beats = 0", [server, here.boot, here.process, at, at])
    query(db, "delete from watched", [])
    cut(db, at)
    true
  end

  # Notes that a backup was cut short or failed at `at`, so it may have sent objects it didn't record: the storage's
  # objects are listed for those once they're older than any backup could still record (`prune/3`).
  defp cut(db, at) do
    query(db, "insert into settings (name, value) values ('cut', ?) on conflict (name) do update set value = excluded.value", [Integer.to_string(at)])
  end

  # Keeps a failure as the problem. Its time stays that of the first of the tries that failed in a row, which is
  # how long backups have been failing (`Backups.call/3` `badge`); a problem of a check is replaced.
  defp record_failure(db, began, text) do
    query(
      db,
      """
      insert into problem (id, at, kind, text) values (1, ?, 'backup', ?)
      on conflict (id) do update set kind = 'backup', text = excluded.text,
        at = case when problem.kind = 'backup' then problem.at else excluded.at end
      """,
      [began, text]
    )
  end

  # Does `fun`, and keeps what it raised as the problem, raising it again.
  defp failing(call, began, fun) do
    fun.()
  rescue
    failed ->
      text = Exception.message(failed)

      transaction(call, fn db ->
        record_failure(db, began, text)
      end)

      OneCore.Call.changed(call)
      reraise "Couldn't back up: #{text}", __STACKTRACE__
  end

  # `call` is passed on to no other server (`@moduledoc`).
  defp run(call, opened, began, pruning) do
    OneCore.Call.changed(call)
    beat = spawn_link(fn -> beat(call, began) end)

    folder = Path.join(System.tmp_dir!(), "backups-" <> Base.encode16(:crypto.strong_rand_bytes(8), case: :lower))

    try do
      File.mkdir_p!(folder)

      made = if pruning, do: latest(call), else: make(call, opened, began, folder)

      # What the walks kept of the list, the cut-short ones' too, once the list is made.
      for key <- Bucket.list(parts()), do: Bucket.remove(key)

      # The run holds `run` until it has pruned, as restic holds its lock: a backup started meanwhile would send
      # objects that no backup in `backups` holds yet, which pruning removes.
      {gone, orphans} = prune(call, opened, began)
      transaction(call, &query(&1, "delete from run", []))
      OneCore.Call.changed(call)

      Map.merge(made, %{gone: gone, orphans: orphans})
    rescue
      failed ->
        text = Exception.message(failed)

        # Kept where it can be: where the lease has moved meanwhile, the next backup takes this one's place as for
        # one cut short. A backup that made its list stays under way until it has pruned, which the next only does.
        moved(fn ->
          transaction(call, fn db ->
            record_failure(db, began, text)
            cut(db, began)
            query(db, "delete from run where at = ? and made = 0", [began])
          end)
        end)

        # A call that fails tells no app that anything changed, as one that succeeds does once it's over.
        OneCore.Call.changed(call)
        reraise "Couldn't back up: #{text}", __STACKTRACE__
    catch
      :throw, {OneCore.Call, :forwarding_loop} ->
        OneCore.Call.changed(call)

        raise "The backup was cut short: its database moved to another server. It carries " <>
                "on from where it stopped within #{div(2 * @stale, 60_000)} minutes."
    after
      Process.unlink(beat)
      Process.exit(beat, :kill)
      File.rm_rf(folder)
    end
  end

  # Makes a backup of the bucket as it is: its list, sent to the storage, and kept here. Gives what `status` says of it.
  defp make(call, opened, began, folder) do
    recover(call, opened, began, Path.join(folder, "recovered"))
    previous = previous(call, opened, Path.join(folder, "previous"))
    changing = changing(call)

    # The logs and snapshots are read last, once everything else is (`@moduledoc`): they're listed again, for their own pass.
    log? = &(&1 =~ ~r{/(log|snapshot)/\d+$})
    other = walk(call, opened, began, previous, changing, "other", &(not log?.(&1)), %{listed: 0, sent: 0, sent_bytes: 0, began: began})
    log = walk(call, opened, began, previous, changing, "log", log?, other)

    # What an app was changing as it began, or is as it ends, may be held in part, so it's left out.
    changing = changing ++ changing(call)
    list = Path.join(folder, "list")
    {blobs, bytes, objects} = write_list(call, list, began, other.parts ++ log.parts, changing)

    name = String.pad_leading(Integer.to_string(began), 16, "0")
    Destination.put_file(opened, "backups/" <> name, list)
    # From when the first of the backups that carried on from each other began.
    took = System.os_time(:millisecond) - log.began
    {sent, sent_bytes} = {log.sent, log.sent_bytes}

    transaction(call, fn db ->
      claimed!(db, began)

      query(
        db,
        "insert into backups (name, at, took, blobs, bytes, sent, sent_bytes, stored, digest) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [name, began, took, blobs, bytes, sent, sent_bytes, File.stat!(list).size, digest_file(list)]
      )

      hold(db, began, objects)
      for table <- ~w(problem listed walked), do: query(db, "delete from #{table}", [])
      query(db, "update run set made = 1", [])
    end)

    %{
      name: name,
      at: began,
      took: took,
      blobs: blobs,
      bytes: bytes,
      sent: sent,
      sent_bytes: sent_bytes
    }
  end

  # The newest backup, as `make/4` gives it.
  defp latest(call) do
    [row] = transaction(call, &query(&1, "select name, at, took, blobs, bytes, sent, sent_bytes from backups order by at desc limit 1", []))
    Map.new(row, fn {key, value} -> {String.to_existing_atom(key), value} end)
  end

  # What the apps that hook `changing` may be changing now (`Backups.offers/0`), for the network and for each person and
  # group, as an app keeps what's deleted for whoever deleted it. One that can't say fails the backup, which can't know
  # what of the bucket it would hold in part.
  defp changing(call) do
    subjects = ["network" | for(folder <- Bucket.folders("users/") ++ Bucket.folders("groups/"), do: String.trim_trailing(folder, "/"))]

    Enum.flat_map(subjects, fn subject ->
      {:ok, parts, failed} = OneCore.Hooks.collect("backups.changing", %{}, {call.actor, subject})

      if failed != %{},
        do: raise("These couldn't say what they're changing: #{Enum.map_join(failed, ", ", fn {app, why} -> "#{app} (#{why})" end)}.")

      parts |> Map.values() |> List.flatten()
    end)
    |> Enum.uniq()
  end

  # Runs `fun`, a transaction of the run's, unless the database's lease has moved to another server.
  defp moved(fun) do
    fun.()
  catch
    :throw, {OneCore.Call, :forwarding_loop} -> :moved
  end

  @doc """
  In a transaction, says the backup that began `at` is still under way, or raises where another took its place: its
  process then stops, as it's linked to it.
  """
  def beaten(db, at) do
    claimed!(db, at)
    query(db, "update run set beat = ?, beats = beats + 1 where at = ?", [System.os_time(:millisecond), at])
  end

  # Raises if the backup that began `at` is no longer the one under way: it was taken to have been cut short, and
  # another took its place.
  defp claimed!(db, at) do
    if query(db, "select 1 from run where at = ?", [at]) == [],
      do: raise("Another backup took its place, as one server saw it say nothing for #{div(@stale, 60_000)} minutes.")
  end

  # Says the backup that began `at` is still under way, every `@beat`, for as long as the backup's process
  # runs: it's linked to it, so it ends with it, however that ends. It stops saying so once the database has moved
  # to another server, and the backup finds that out at its next transaction.
  defp beat(call, at) do
    receive do
    after
      @beat ->
        said =
          moved(fn ->
            transaction(call, &beaten(&1, at))
          end)

        if said != :moved, do: beat(call, at)
    end
  end

  # What this app keeps, which backups the storage holds and which of its objects holds what, the storage holds
  # itself, in each backup's list, and how often backups are made, in `settings/every` (`Backups`' `schedule`). So none
  # of it is backed up (`walk/7`): each page of a backup wrote to it, and its log was two thirds of what the next backup
  # sent (the personal network's, 4 Dec). Where none of it is here, as after a restore, it's read back from the storage
  # before a backup begins, so the backup sends again nothing the storage has, and prunes none of what its backups hold
  # as orphans. So is which backups hold each object (`hold/3`), from the lists of those it isn't recorded of yet, the
  # oldest first, as where it was never recorded.
  defp recover(call, opened, began, path) do
    {backups, held} =
      transaction(call, fn db ->
        {query(db, "select name, digest from backups order by at", []), query(db, "select value from settings where name = 'held'", [])}
      end)

    if backups == [] do
      with every when is_binary(every) <- Destination.get(opened, "settings/every") do
        transaction(call, fn db ->
          claimed!(db, began)
          query(db, "insert or replace into settings (name, value) values ('every', ?)", [every])
        end)
      end
    end

    listed = if backups == [], do: for({"backups/" <> name, _modified} <- Destination.list(opened, "backups/"), do: %{"name" => name}), else: backups
    since = with [%{"value" => at}] <- held, do: String.to_integer(at), else: (_ -> -1)
    unrecorded = Enum.filter(listed, &(String.to_integer(&1["name"]) > since))

    # What was sent before may have orphans beside it, which no record says were looked for.
    if unrecorded != [] and held == [], do: transaction(call, &cut(&1, began))

    for {%{"name" => name} = backup, number} <- Enum.with_index(unrecorded, 1) do
      OneCore.Call.stage(call, "Reading backup #{number} of #{length(unrecorded)} back from #{String.downcase(@storage)}")

      if backup["digest"],
        do: fetch(opened, backup, path),
        else: Destination.get_file(opened, "backups/" <> name, path) || raise("#{@storage} doesn't have backup #{name}'s list of blobs")

      {blobs, bytes, objects} =
        path
        |> Backups.List.stream()
        |> Stream.chunk_every(@page)
        |> Enum.reduce({0, 0, MapSet.new()}, fn held, {blobs, bytes, objects} ->
          if backups == [] do
            transaction(call, fn db ->
              claimed!(db, began)
              keep(db, for(%{"object" => object, "sha256" => sha256, "size" => size} <- held, do: %{object: object, sha256: sha256, stored: size}))
            end)
          end

          {blobs + length(held), bytes + Enum.sum_by(held, & &1["size"]), Enum.reduce(held, objects, &MapSet.put(&2, &1["object"]))}
        end)

      transaction(call, fn db ->
        claimed!(db, began)

        query(
          db,
          "insert or ignore into backups (name, at, took, blobs, bytes, sent, sent_bytes, stored, digest) values (?, ?, 0, ?, ?, 0, 0, ?, ?)",
          [name, String.to_integer(name), blobs, bytes, File.stat!(path).size, digest_file(path)]
        )

        hold(db, String.to_integer(name), objects)
      end)
    end
  end

  @doc """
  In a transaction, records that the backup that began `at` holds `objects`, as the next after the last one recorded:
  for each object it holds that the one before didn't, a run of backups that hold it begins, and for each the one before
  held that it doesn't, its run ends with that one. So a backup holds the objects with a run its time is in, and the
  objects no kept backup holds are found with no list read, however many backups there are (`prune/3`); and making a
  backup writes only what changed since the one before.
  """
  def hold(db, at, objects) do
    open = for row <- query(db, "select object from held where last is null", []), into: MapSet.new(), do: row["object"]
    for object <- MapSet.difference(objects, open), do: query(db, "insert into held (object, first) values (?, ?)", [object, at])

    with [%{"value" => before}] <- query(db, "select value from settings where name = 'held'", []) do
      for object <- MapSet.difference(open, objects),
          do: query(db, "update held set last = ? where object = ? and last is null", [String.to_integer(before), object])
    end

    query(db, "insert into settings (name, value) values ('held', ?) on conflict (name) do update set value = excluded.value", [Integer.to_string(at)])
  end

  # The last backup's list of blobs read back into the file at `path`, or `nil` where there's been none: what it held of
  # each blob by its key and tag.
  defp previous(call, opened, path) do
    case transaction(call, &query(&1, "select name, digest from backups order by at desc limit 1", [])) do
      [] -> nil
      [last] -> fetch(opened, last, path)
    end
  end

  # A backup's list of blobs, read back into the file at `path` as it was sent, by its digest, or raises.
  defp fetch(opened, %{"name" => name, "digest" => digest}, path) do
    Destination.get_file(opened, "backups/" <> name, path) ||
      raise "#{@storage} doesn't have backup #{name}'s list of blobs"

    if digest_file(path) != digest,
      do: raise("#{@storage} doesn't have backup #{name}'s list of blobs as it was sent")

    path
  end

  # Lists the bucket's blobs that `phase` says are this pass's, a page at a time as the bucket gives them, in its order,
  # from after the last page a backup cut short got through, and reads from the last backup's list at `previous`
  # alongside, in the same order, what it held of each by its key and tag, as a merge of two sorted lists does. A list
  # made by a backup holds its blobs in the order the bucket gave them, so each is found as it's reached; one that isn't
  # in that order only has what it holds out of it read again. What the storage doesn't have is read from the
  # bucket and sent, a few at once. What each page adds to the list, a line of JSON a blob, is kept in the bucket among
  # what's made again when it's missing, and the page as done, by its last key, in `walked`, as the backup that `began`
  # then while it's the one under way. A blob removed since it was listed isn't there to back up. Gives `state` with
  # how many blobs were listed and sent, bytes sent, when the first backup that got this far began, and the parts of
  # the list in order. What an app is `changing` isn't read: the list leaves it out (`write_list/5`), so no backup's has it
  # to match, and each backup would read all of it again.
  defp walk(call, opened, began, previous, changing, pass, phase, state) do
    walked = transaction(call, &query(&1, "select * from walked where pass = ? order by last", [pass]))

    {start, state} =
      case List.last(walked) do
        nil -> {nil, state}
        last -> {last["last"], %{listed: last["listed"], sent: last["sent"], sent_bytes: last["sent_bytes"], began: last["began"]}}
      end

    cursor = %{list: previous && Backups.List.open(previous), head: if(previous, do: nil, else: :done)}

    try do
      {_cursor, state, parts, batch} =
        Bucket.stream_tagged("", start)
        |> Stream.reject(&(&1 == []))
        |> Enum.reduce({cursor, state, for(%{"part" => part} <- Enum.reverse(walked), part, do: part), batch()}, fn listed, {cursor, state, parts, batch} ->
          page = for {key, _tag} = blob <- listed, phase.(key) and not String.starts_with?(key, [call.own.prefix | changing ++ Bucket.remade()]), do: blob
          {entries, read, sent, cursor} = if page == [], do: {[], [], [], cursor}, else: back_up_page(call, opened, page, cursor, phase, state, batch.known)
          state = %{state | listed: state.listed + length(entries), sent: state.sent + length(sent), sent_bytes: state.sent_bytes + Enum.sum_by(sent, & &1.stored)}

          {last, _tag} = List.last(listed)

          batch = %{
            batch
            | entries: [entries | batch.entries],
              listed: read ++ batch.listed,
              sent: sent ++ batch.sent,
              known: Enum.reduce(sent, batch.known, &Map.put(&2, &1.sha256, &1.object)),
              last: last
          }

          if System.monotonic_time(:millisecond) - batch.since >= @flush do
            {part, batch} = flush(call, began, pass, state, batch)
            {cursor, state, if(part, do: [part | parts], else: parts), batch}
          else
            {cursor, state, parts, batch}
          end
        end)

      {part, _batch} = flush(call, began, pass, state, batch)
      parts = if part, do: [part | parts], else: parts
      Map.put(state, :parts, Enum.reverse(parts))
    after
      if cursor.list, do: Backups.List.close(cursor.list)
    end
  end

  # What the pages since the last `flush/5` got through: their blobs' entries of the list, the blobs read (`listed`) and
  # the objects sent for them, and `known`, the sent ones by their digest, as the blobs of the next page that hold the
  # same are not sent again; and `last`, the last key of the last page. `since` is when it began.
  defp batch, do: %{entries: [], listed: [], sent: [], known: %{}, last: nil, since: System.monotonic_time(:millisecond)}

  # Keeps what the pages in `batch` got through in one transaction, as they're recorded together so a backup cut short
  # carries on from the last of them with each of their blobs read and sent kept, and what each adds to the backup's
  # list, a line of JSON a blob, in one part in the bucket among what's made again when it's missing (`parts/0`). Gives
  # the part, which is named by the backup that made it and the last key, which no other part has, or `nil` where it
  # holds no blob, and an empty batch. It's the one write a backup makes while it walks, so its cost is every
  # `@flush`, however many pages it holds.
  defp flush(_call, _began, _pass, _state, %{last: nil} = batch), do: {nil, batch}

  defp flush(call, began, pass, state, batch) do
    entries = batch.entries |> Enum.reverse() |> Enum.concat()

    part =
      if entries != [] do
        part = parts() <> "#{began}-#{pass}-" <> Base.encode16(:crypto.hash(:sha256, batch.last), case: :lower)
        :ok = Bucket.write(part, Enum.map(entries, &[JSON.encode!(&1), ?\n]) |> IO.iodata_to_binary())
        part
      end

    transaction(call, fn db ->
      claimed!(db, began)
      keep(db, Enum.reverse(batch.sent))

      for blob <- Enum.reverse(batch.listed) do
        query(db, "insert or replace into listed (key, tag, object, size, sha256) values (?, ?, ?, ?, ?)", [
          blob.key,
          blob.tag,
          blob.object,
          blob.size,
          blob.sha256
        ])
      end

      query(db, "insert into walked (pass, last, part, listed, sent, sent_bytes, began) values (?, ?, ?, ?, ?, ?, ?)", [
        pass,
        batch.last,
        part,
        state.listed,
        state.sent,
        state.sent_bytes,
        state.began
      ])
    end)

    {part, batch()}
  end

  # Backs up the blobs of `page`: those with the same tag as the last backup or a backup cut short (`kept/4`) aren't
  # read again. Gives the page's blobs as the list holds them, by key, those read, the objects sent, and the cursor after
  # them. `known` is the objects sent since the last that was kept, by their digest.
  defp back_up_page(call, opened, page, cursor, phase, state, known) do
    {matched, cursor} = matched(cursor, page, phase)
    kept = kept(call, page, matched)
    changed = for {key, _tag} <- page, not is_map_key(kept, key), do: key

    OneCore.Call.stage(call, "Backing up: #{state.listed} blobs listed")
    {read, sent} = if changed == [], do: {[], []}, else: read(call, opened, changed, known)

    {Enum.sort_by(Map.values(kept) ++ read, & &1.key), read, sent, cursor}
  end

  # Where the parts of the list of the backup under way are kept.
  defp parts, do: Bucket.cache("backups/")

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
  defp kept(call, page, matched) do
    transaction(call, fn db ->
      listed =
        for row <- query(db, "select key, tag, object, size, sha256 from listed where key in (#{marks(page)})", Enum.map(page, &elem(&1, 0))),
            into: %{},
            do: {row["key"], row}

      tags = Map.new(page)
      found = for {key, blob} <- Map.merge(matched, listed), blob["tag"] == tags[key], do: blob

      there =
        if found == [],
          do: MapSet.new(),
          else:
            for(
              row <- query(db, "select object, sha256 from objects where object in (#{marks(found)})", Enum.map(found, & &1["object"])),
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

  # Reads each of `keys` from the bucket, hashes it and sends what the storage doesn't have: the blobs read, and
  # the objects sent. Each is read into a file of its own, hashed there and sent from there, so a backup holds a little
  # of each at a time, however large the blobs. What was sent and read is kept with the pages after it (`flush/5`), and
  # an object as big as `@kept_at` as it's sent, so a backup cut short, as by its server restarting, sends and reads
  # little of it again.
  defp read(call, opened, keys, known) do
    folder = Path.join(System.tmp_dir!(), "backups-" <> Base.encode16(:crypto.strong_rand_bytes(8), case: :lower))
    File.mkdir_p!(folder)

    try do
      files = for {key, {:ok, tag, file}} <- Enum.zip(keys, downloaded(keys, folder)), do: {key, tag, file, File.stat!(file).size, digest_file(file)}

      known =
        transaction(call, fn db ->
          for row <- query(db, "select sha256, object from objects where sha256 in (#{marks(files)})", Enum.map(files, &elem(&1, 4))),
              into: known,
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

      {read, new}
    after
      File.rm_rf(folder)
    end
  end

  # Writes the list of blobs of the backup that `began` at `path`, as JSON as `one restore` reads it, from the lines of
  # JSON in each of `parts`, read from the bucket, leaving out the blobs under `changing`. Gives how many blobs it holds,
  # their bytes and the objects they're in. A part that's gone, as what's made again when it's missing may be, has the
  # next backup list the bucket again from the start.
  defp write_list(call, path, began, parts, changing) do
    File.open!(path, [:write, :binary], fn out ->
      IO.binwrite(out, ~s({"at":#{began},"blobs":[))

      held =
        parts
        |> Stream.flat_map(fn part ->
          case Bucket.read(part) do
            {:ok, lines, _tag} ->
              String.split(lines, "\n", trim: true)

            :absent ->
              transaction(call, &query(&1, "delete from walked", []))
              raise "Part of the backup's list was removed from the bucket, so the next backup lists the bucket again."
          end
        end)
        |> Stream.map(&{&1, JSON.decode!(&1)})
        |> Stream.reject(fn {_line, %{"key" => key}} -> String.starts_with?(key, changing) end)
        |> Enum.reduce({0, 0, MapSet.new()}, fn {line, %{"size" => size, "object" => object}}, {blobs, bytes, objects} ->
          IO.binwrite(out, [if(blobs > 0, do: ",", else: ""), line])
          {blobs + 1, bytes + size, MapSet.put(objects, object)}
        end)

      IO.binwrite(out, "]}")
      held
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

  # Sends `objects`, a few at once, since each is a round trip to the storage that a small one is all of, and gives
  # what each is as a row of `objects`. One this big is kept as soon as it's sent, since sending it took long enough
  # to be cut short in the middle of the rest.
  defp upload(call, opened, objects) do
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
        if sent.stored >= @kept_at, do: transaction(call, &keep(&1, [sent]))
        sent

      {:ok, {:error, why}} ->
        raise why
    end)
  end

  defp keep(db, objects) do
    for object <- objects do
      query(db, "insert or ignore into objects (object, sha256, stored) values (?, ?, ?)", [
        object.object,
        object.sha256,
        object.stored
      ])
    end
  end

  # Removes the backups the rule doesn't keep, and any list in the storage of none it keeps, then the objects no backup
  # kept holds, as `held` says (`hold/3`), and the runs of backups there that hold no kept backup. Then, once a backup
  # that was cut short or failed is older than any backup that could still record what it sent (`@orphaned`), the
  # objects that no backup was ever kept with: an object sent but not yet recorded then. Gives how many backups went
  # and how many objects of the second kind were there. An object that no backup holds is removed from the storage
  # before it's removed from what's recorded, so one cut short in between is removed again by the next.
  defp prune(call, opened, began) do
    backups = transaction(call, &query(&1, "select name, at from backups order by at desc", []))
    kept = retained(backups, System.os_time(:millisecond))
    gone = backups -- kept

    # A list sent by a backup cut short before it was recorded goes too.
    names = MapSet.new(kept, & &1["name"])
    for {"backups/" <> name, _modified} <- Destination.list(opened, "backups/"), name not in names, do: Destination.remove(opened, "backups/" <> name)

    OneCore.Call.stage(call, "Pruning: removing what no backup holds")
    holds = "select 1 from backups where backups.at >= held.first and (held.last is null or backups.at <= held.last)"

    unheld =
      transaction(call, fn db ->
        for %{"name" => name} <- gone, do: query(db, "delete from backups where name = ?", [name])
        query(db, "select object from objects where not exists (select 1 from held where held.object = objects.object and exists (#{holds}))", [])
      end)

    for page <- Enum.chunk_every(unheld, @forgotten) do
      for %{"object" => object} <- page, do: Destination.remove(opened, "objects/" <> object)
      transaction(call, fn db -> for %{"object" => object} <- page, do: query(db, "delete from objects where object = ?", [object]) end)
    end

    transaction(call, &query(&1, "delete from held where not exists (#{holds})", []))

    cut = transaction(call, &query(&1, "select value from settings where name = 'cut'", []))

    orphans =
      with [%{"value" => at}] <- cut,
           true <- String.to_integer(at) < began - @orphaned,
           do: remove_orphans(call, opened, began, at),
           else: (_ -> 0)

    {length(gone), orphans}
  end

  # Lists the storage's objects and removes those older than `@orphaned` before the backup that `began` then that
  # aren't recorded, as no backup that was cut short or failed `cut` or before can still record them. Gives how many.
  defp remove_orphans(call, opened, began, cut) do
    OneCore.Call.stage(call, "Pruning: looking for objects nothing records")

    orphans =
      Destination.list(opened, "objects/")
      |> Stream.filter(fn {_name, modified} -> modified < began - @orphaned end)
      |> Stream.map(fn {"objects/" <> object, _modified} -> object end)
      |> Stream.chunk_every(@page)
      |> Enum.reduce(0, fn page, orphans ->
        recorded = transaction(call, &for(row <- query(&1, "select object from objects where object in (#{marks(page)})", page), into: MapSet.new(), do: row["object"]))
        orphaned = Enum.reject(page, &MapSet.member?(recorded, &1))
        for object <- orphaned, do: Destination.remove(opened, "objects/" <> object)
        orphans + length(orphaned)
      end)

    transaction(call, &query(&1, "delete from settings where name = 'cut' and value = ?", [cut]))
    orphans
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
  Reads the newest backup back whole, its list of blobs and every object it holds, and compares each
  with what was sent. Says what it read, how long it took, and which blobs aren't as they were sent.
  """
  def check(call) do
    began = System.os_time(:millisecond)
    opened = Destination.open()

    {backup, objects} =
      transaction(call, fn db ->
        {List.first(query(db, "select name, digest from backups order by at desc limit 1", [])),
         Map.new(query(db, "select object, sha256 from objects", []), &{&1["object"], &1["sha256"]})}
      end)

    if backup,
      do: check(call, opened, began, backup, objects),
      else: %{backup: nil}
  end

  # How long the storage has to give back one object as a check reads it: the largest a blob is (64 MB, a message's
  # most) over a slow link. And how many it reads at once: most objects are small, so a check waits on each one's round
  # trip more than on bytes, and 8 at once took the personal network's 13 minutes and more, longer than its server ran
  # between releases.
  @reads_within 300_000
  @checks 32

  defp check(call, opened, began, backup, objects) do
    %{"name" => name} = backup
    {listed_ok, blobs} =
      try do
        {true, listed(opened, backup)}
      rescue
        _not_as_sent -> {false, []}
      end

    held = blobs |> Enum.map(& &1["object"]) |> Enum.uniq()
    OneCore.Call.stage(call, "Checking: #{length(held)} objects to read back")

    # What an earlier check of this backup, cut short, read is kept (`checked`), so this one reads only the rest, and
    # its time counts from when the first began.
    done =
      transaction(call, fn db ->
        query(db, "delete from checked where backup != ?", [name])
        query(db, "select object, bytes, digest, began from checked", [])
      end)

    began = Enum.min([began | Enum.map(done, & &1["began"])])
    already = MapSet.new(done, & &1["object"])

    # Each object is hashed as it's read and let go, so a check holds a few objects at a time, however large the
    # backup, and what it read is kept a few hundred objects at a time. One the storage doesn't give back in
    # time, as a machine that's there but stuck, fails the check, saying so: what it couldn't read isn't known to be
    # wrong.
    read =
      held
      |> Enum.reject(&(&1 in already))
      |> Task.async_stream(&read_back(opened, &1), max_concurrency: @checks, timeout: @reads_within, on_timeout: :kill_task, zip_input_on_exit: true)
      |> Stream.map(fn
        {:ok, read} -> read
        {:exit, {object, :timeout}} -> raise "#{@storage} didn't give back #{object} within #{div(@reads_within, 60_000)} minutes"
      end)
      |> Stream.chunk_every(500)
      |> Stream.with_index(1)
      |> Enum.flat_map(fn {reads, chunk} ->
        transaction(call, fn db ->
          for {object, bytes, digest} <- reads,
              do: query(db, "insert or replace into checked (backup, object, bytes, digest, began) values (?, ?, ?, ?, ?)", [name, object, bytes, digest, began])
        end)

        OneCore.Call.stage(call, "Checking: #{min(chunk * 500 + MapSet.size(already), length(held))} of #{length(held)} objects read back")
        reads
      end)
      |> Enum.concat(Enum.map(done, &{&1["object"], &1["bytes"], &1["digest"]}))

    transaction(call, &query(&1, "delete from checked", []))

    wrong = for {object, _bytes, digest} <- read, digest != objects[object], into: MapSet.new(), do: object
    bytes = Enum.sum_by(read, fn {_object, bytes, _digest} -> bytes end)
    took = System.os_time(:millisecond) - began
    message = "#{@storage}: read back backup #{name}, #{length(held)} objects, #{size(bytes)}, in #{seconds(took)}."

    case {listed_ok, for(%{"key" => key, "object" => object} <- blobs, object in wrong, do: key)} do
      {true, []} ->
        %{backup: name, objects: length(held), bytes: bytes, took: took}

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
              do: query(db, "delete from objects where object = ?", [object])

          query(db, "insert or replace into problem (id, at, kind, text) values (1, ?, 'check', ?)", [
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
  Brings back what backup `backup` holds under `blobs` that's gone from the bucket. Changes nothing
  that's there.
  """
  def restore(backup, blobs) do
    began = System.os_time(:millisecond)
    opened = Destination.open()

    name =
      backup ||
        with({name, _modified} <- opened |> Destination.list("backups/") |> Enum.to_list() |> List.last(), do: name) ||
        raise("#{@storage} has no backup yet.")

    name = String.replace_prefix(name, "backups/", "")
    listed = Destination.get(opened, "backups/" <> name) || raise "#{@storage} has no backup #{name}."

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

  # The blobs `backup` holds, as its list in the storage says, which is read back as it was sent, by its digest, or
  # raises.
  defp listed(opened, %{"name" => name, "digest" => digest}) do
    json = Destination.get(opened, "backups/" <> name) || ""

    if digest(json) != digest,
      do: raise("#{@storage} doesn't have backup #{name}'s list of blobs as it was sent")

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
