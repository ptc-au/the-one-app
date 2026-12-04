defmodule Database.Lease do
  @moduledoc """
  One database on this server: open here while this server holds its lease, and otherwise only known to be held by
  another.

  The server holding the lease keeps the database as a file of its own, which is only a copy: the log in the
  bucket is the database. A transaction commits to that file, and its pages are then written as the log's next
  entry. Only once that's written is the transaction answered, so nothing answered is lost with this server. If
  another server wrote that entry first, this one lost the lease without knowing: it throws its copy away, and
  what it had committed there with it.

  As it hands the lease on, or stops between transactions, it keeps that copy on its own disk, named by the log's
  entry it's the database as of, and when it holds the lease again, as once it has started again for an update, it
  reads only the log's entries after that one into it (`Rules.from/2`), not the whole database from the bucket.

  A server that can't reach the one holding the lease takes it, even while that one is up and answering others, and
  that one learns so only by looking at the log. Meanwhile it answers what only reads from its copy, which is the
  database as the log had it at the entry it last read: never what wasn't, and never what the log could still lose.
  No clock decides that, so none can make it wrong, as two servers' clocks run apart at a rate no doc bounds. Each
  answer says the entry it's as of, which its caller says in its next request (`OneCore.Call.session/2`), as Cosmos
  DB's session token does: a server whose copy is older than what the caller has seen looks at the log's next entry
  first, and passes the call on where another server wrote it, so a caller never sees its own write missing or
  anything go back, whichever server answers it. A transaction can ask for the latest too (`Database.transaction/4`),
  as one deciding something outside the database does, and is answered only after a look begun after it was asked
  finds that entry free, as etcd's linearizable read is.

  One transaction that writes runs at a time, and the next begins after the last is in the bucket, so none sees what
  could still be lost. Its write is sent in a process of its own, and meanwhile a transaction that only reads is
  answered from the copy as it was before that write (a second connection to it, in a read transaction begun before
  the write was committed, as SQLite's write-ahead log keeps it), while the lease holds: a bucket that's slow to answer
  a write, or gone, holds up none of the reads, as every call's hooks read Permissions' and Sign-in's databases. A
  write the bucket hasn't answered within `@written_within` is answered as taking longer, never as failed, and its copy
  thrown away, since whether the write got there only the log says.

  The server holding the lease also makes the calls of the app's scheduled jobs and timers. Each is marked as run in
  the transaction that finds it due (`Database.Timers.due/3`), and called, in a process of its own, only once that's
  in the log: so the log's fencing has one server make each call, once, and a server that takes the lease, or this
  one started again, finds it made, even while that call runs on. A call is never stopped by the lease moving.

  A call says what wraps the artifact it has (`OneCore.Artifact`). If that isn't what this was opened with, the
  database closes, and the call opens it again: an encrypted artifact's keys are given anew to a server that was
  taken off it and chosen again, and what it had open is from before another server wrote.

  It's a `:gen_statem`, in one of these states:

  - `:looking`: it's reading the log, in a process of its own, as it does when it starts, after it lost the
    lease or a write it couldn't finish, and to take the lease over from the server it follows. A transaction waits for it, until the bucket hasn't answered its first read
    for `@renew_within`; then it's `:unreached`, and a transaction is refused at once while it reads the log again
    every `@renew_every`. So a database started again while the bucket is away doesn't hold up whoever asked for it.
  - `{:following, server}`: `server` holds the lease. A transaction is answered with who holds it, to be passed on
    to them, unless they aren't ready and this server is (`handed_on?/2`): then it takes the lease from them at once,
    once each time a server says what it is, as the log lets it. One they didn't run has this server read what
    was logged after the last entry it read, and take the lease if they handed it on, or if that's nothing and it's not the one out of reach (`Database.transaction/3`),
    looking at the log meanwhile; one that another server took meanwhile is followed there. `nil` is nobody: the log is empty or handed on, and this server isn't up
    to take it.
  - `:holding`: each transaction's write is logged as it commits.
  - `:writing`: a transaction's write is being logged. One that only reads is answered from the copy as it was
    before it, and one that would write raises there (the copy's connection that only reads, `pragma query_only`), is
    rolled back, and waits for that write, as does one whose caller has seen a newer entry.

  It moves between them by reading the log (`look/2`): to `:holding` with the database opened if the log names
  this server, after taking the lease if the log is empty, and otherwise to following the server it names. One that
  finds another server wrote the log's next entry has lost the lease, and reads the log again.

  Only a server that's up takes the lease (`OneCore.Server.up?/0`): a build being tried that can't be reached by its
  key, or a server that's stopping, would have everyone pass their calls to it and wait. It still holds the lease
  the log gave it before it started, which everyone passes their calls to already. Nor does one the relay says isn't
  ready, as one it judges overloaded isn't, and one holding it that isn't ready hands it on once another is, as a call
  goes (`OneCore.Placement.place/3`). There's no ranking: the lease stays where it is while its holder is ready.

  A server whose own work on the database fails, as one out of files does, hands its lease on as well, and takes
  none for a while: an app's own error is its caller's, but one opening its copy or reading SQLite's log is this
  server's, and every call passed to it would fail the same way while it kept the lease.

  A server that stops as it's asked to hands its leases on: it writes the log's next entry naming nobody, once it
  answers nothing more from its copy, and whoever asks next takes it and writes at once, with nothing to wait out. It
  does so as soon as another ready server may take them, not once its process stops: a server stopping answers what it
  took already, for up to 15 s (`OneCore.Application.prep_stop/1`), and takes nothing new, so every other server's
  call waited on a lease it held meanwhile, and Permissions' and Sign-in's hooks gave up at 10 s, as servers restarted
  for an update (21 Nov). Where no other is ready, it keeps them as it stops, so what it took, its jobs and hooks
  among it, is answered, and hands them on as its process ends. What it's still running is passed to whoever takes the
  lease, and it takes none back, not even for a call it took before it said it's stopping that no other server ran:
  that call fails, as it would on a server that had stopped. Taking them back had one stopping take the leases it had
  just handed on, and hand them on again (2 Dec, Permissions' and Virtual Office's, as ptc-network-server restarted).

  A server whose next build takes over from it, as `one serve run` takes an update (`OneCore.Placement.returning?/1`),
  hands nothing on: that build answers by the same key, so it holds each lease the log names it for at once, from the
  copy kept here, and every other server asks it rather than taking the lease, until it doesn't answer. Handing them on
  had the network's Cloudflare fallback, awake just then, take every lease, and the next build take them back, each move
  seconds of "isn't answering right now" (personal network, 4 Dec).

  A lease belongs to whichever server the others reach, whatever its machine, as a lease in Chubby or etcd lasts only
  while its holder answers: a holder frozen, asleep, or behind a firewall that keeps the others out, though it still
  reaches the bucket, is taken over from once a server that can't reach it finds that another can't either, or that
  there's no other to ask (`Database.transaction/3`). One that couldn't reach the holder, and found no other server to
  ask, doesn't take the lease while the relay at the network's address still reaches that one
  (`OneCore.Servers.answers?/2`): it's the one out of reach, as a laptop that has just woken is, or a server that has
  just started on Cloudflare, and taking the lease would have it move back and forth (personal network, 4 Dec: the
  Cloudflare fallback, woken by each release, took every lease from its home server, which took them back seconds
  later). A holder that answers neither has lost it, however recently the relay last saw it: being connected there
  isn't answering.

  A server looks at the log's next entry in the background every `@renew_every` while it has been asked for a
  transaction in the last `@renewed_while`, so one that lost the lease without knowing finds out soon, and passes its
  calls on. That's for speed only: a clock that runs fast, slow or jumps makes it look early or late, and nothing
  it answers wrong. The network's active server looks once in each of the edge's epochs (`renew/1`): while the edge
  names it, no other server takes a lease (`takes/1`).
  """
  @behaviour :gen_statem
  require Logger
  alias Database.Log
  alias Database.Lease.Rules
  alias OpenTelemetryAPIExperimental.{Counter, Histogram}
  require Counter
  require Histogram

  # The fewest pages logged since a snapshot before the next, so that a small database isn't kept whole on every
  # other write. An entry that only takes the lease counts as a page: a server opening the database reads every
  # entry since the snapshot, while every call waits, and servers taking the lease from each other log nothing else.
  @least 64

  # How often, in milliseconds, a server looks at the log's next entry in the background while its database is in
  # use, and for how long after its last transaction: how soon one that lost the lease without knowing finds out.
  @renew_every 2_000
  @renewed_while 60_000

  # How long a transaction that has to look at the log's next entry first (`caught_up/1`), or reading the log as it
  # opens, waits for the bucket: it answers a read well within a second (`OneCore.Bucket.S3`), and one that hasn't
  # in this long isn't answering.
  @renew_within 2_000

  # How long, in milliseconds, a transaction's write may take to reach the bucket before it's answered as taking
  # longer (`unwritten/4`), and this many
  # more for each kilobyte of it: the bucket answers a write well within a second, and every hook gives up at 10 s
  # (`OneCore.Hooks`).
  @written_within 8_000

  # What SQLite says of a write to a copy that's read-only (`pragma query_only`), as `Database.query/3` raises it.
  @read_only "attempt to write a readonly database"

  # What it keeps besides its state. `db` is the copy while it's open, with the build of `Sqlite` that opened it,
  # `{sqlite, db}`, which is the build it's used with (`OneCore.Nif`), `number` the log's last entry it read or
  # wrote, `logged` the pages logged since the last snapshot and `pages` the copy's size; `renewing` the look
  # at the log under way in the background, `unreached` why the last look couldn't read the bucket, `used` when by its
  # monotonic clock it last ran a transaction, and `ticking` whether it looks again every `@renew_every`; `reader` the
  # copy's second connection, which only reads, `checked` the server it follows that it read the log for, as that one
  # would have handed the lease on (`handed_on?/2`), since a server last said what it is, `writing` the write being
  # logged (`write/4`), `looking` the
  # process reading the log (`looking/3`), and `taking` the take-over waiting on it, to be answered; `renewing_in` the
  # epoch of the network's active server the look under way began in, where this one is it, and `looked_in` the last
  # such epoch a look found nobody took the lease in (`renew/1`). A field's default is what's safe for a database that was open under a
  # version of this module without it (`code_change/4`).
  defstruct [
    :artifact,
    :server,
    :folder,
    :db,
    :reader,
    :writing,
    :looking,
    :failed,
    :taking,
    :renewing,
    :unreached,
    :used,
    :checked,
    :renewing_in,
    :looked_in,
    vacuum: false,
    ticking: false,
    number: 0,
    logged: 0,
    pages: 0
  ]

  # How long, in milliseconds, a server that's stopping waits for the bucket to answer its handing the lease on: the
  # bucket answers a write well within a second, and OTP gives a process 5 s to stop.
  @handed_within 2_000

  # How long, in milliseconds, a server whose own copy of the database failed takes no lease after it handed this one
  # on, so a server that can open files takes it rather than this one again (`failed/4`).
  @failed_for 60_000

  @doc """
  The process for the database that is the calling app's own artifact, on the server running the call. It
  outlives the call that started it, and carries on through this app's updates with the database open.
  """
  def of(%OneCore.Call{own: artifact, server: server, folder: folder} = call) do
    OneCore.Call.process(call, __MODULE__, {server, artifact.prefix}, {artifact, server, Path.join(folder, "database")})
  end

  @impl true
  def callback_mode, do: :handle_event_function

  # `folder` is where this server keeps its copy, which is nobody else's.
  @impl true
  def init({artifact, server, folder}) do
    # So it hears its server stopping, and hands its lease on where another may take it, or as its process ends
    # (`terminate/3`).
    Process.flag(:trap_exit, true)
    Registry.register(OneCore.Waiting, :status, nil)
    # And that another server came or went, or said what it is, which may be one to hand it to (`yields?/1`).
    Registry.register(OneCore.Waiting, :seen, nil)
    measures()
    {:next_state, state, data, actions} = looking(%__MODULE__{artifact: artifact, server: server, folder: folder})
    {:ok, state, data, actions}
  end

  # What the process reading the log found, where it's `{answer, {state, looked}}`, of which only what reading the log
  # changes is kept, and a take-over waiting on it is answered `answer`. One that couldn't read it has calls refused,
  # and reads it again in a while.
  @impl true
  def handle_event(:info, {ref, found}, state, %{looking: %Task{ref: ref}} = data) when state in [:looking, :unreached] do
    Process.demonitor(ref, [:flush])
    data = %{data | looking: nil}

    case found do
      {:unreached, why} ->
        Logger.warning("#{data.artifact.prefix}: couldn't read its log: #{why}")
        {:next_state, :unreached, %{data | unreached: why, taking: nil}, [{:state_timeout, @renew_every, :look} | told(data, :unreached)]}

      {answer, {state, looked}} ->
        kept = Map.take(looked, [:number, :db, :reader, :logged, :failed])
        moved({state, Map.merge(%{data | unreached: nil, taking: nil}, kept)}, told(data, answer))
    end
  end

  # The bucket answered its first read: calls wait for the rest.
  def handle_event(:info, {:reached, pid}, :looking, %{looking: %Task{pid: pid}}),
    do: {:keep_state_and_data, {:state_timeout, :cancel}}

  def handle_event(:state_timeout, :unreached, :looking, data),
    do: {:next_state, :unreached, %{data | unreached: "the bucket hasn't answered for #{@renew_within} ms", taking: nil}, told(data, :unreached)}

  def handle_event(:state_timeout, :look, :unreached, data), do: {:keep_state, in_task(data, looks(data))}

  # The server this one follows didn't run a call passed on to it, `why` (`taken/4`): the log is read in a process of
  # its own, as it is to look at it, and the call is answered once it's read, or refused once the bucket hasn't answered
  # for `@renew_within`.
  def handle_event({:call, from}, {:take_over, server, why}, {:following, server}, data),
    do: looking(%{data | taking: from}, [], fn reached -> taken(data, server, why, reached) end)

  # Another holds it now, or this server does: the call is asked again, and goes there.
  def handle_event({:call, from}, {:take_over, _server, _why}, _state, _data),
    do: {:keep_state_and_data, {:reply, from, :ok}}

  # Anything else is asked with what wraps the artifact of the call that asks: once a write being logged is done.
  def handle_event({:call, _from}, {codec, _ask}, :writing, %{artifact: %{codec: was}}) when codec != was,
    do: {:keep_state_and_data, :postpone}

  def handle_event({:call, from}, {codec, _ask}, _state, %{artifact: %{codec: was}}) when codec != was,
    do: {:stop_and_reply, :normal, {:reply, from, :codec_changed}}

  # One it follows that isn't to keep the lease, as it isn't ready and this one is (`handed_on?/2`), is asked nothing:
  # this server takes the lease from it at once, where the log says it still holds it or handed it on, and runs the
  # call, and otherwise goes by who the log says holds it now. Its fencing token is the log's next entry, which it
  # writes only where nobody did (`Database.Log`), so whatever the other writes late is refused.
  def handle_event({:call, from}, {_codec, ask}, {:following, server}, data) when elem(ask, 0) in [:transaction, :schedule] do
    if server != nil and data.checked != server and handed_on?(data, server),
      do: looking(%{data | checked: server}, [:postpone], fn reached -> taken(data, server, :unready, reached) end),
      else: {:keep_state, %{data | checked: server}, {:reply, from, {:held_by, server}}}
  end

  def handle_event({:call, _from}, {_codec, ask}, :looking, _data) when elem(ask, 0) in [:transaction, :schedule],
    do: {:keep_state_and_data, :postpone}

  def handle_event({:call, from}, {_codec, ask}, :unreached, data) when elem(ask, 0) in [:transaction, :schedule] do
    Logger.warning("#{data.artifact.prefix}: refused a transaction, as it couldn't read its log: #{data.unreached}")
    {:keep_state_and_data, {:reply, from, :unreached}}
  end

  # A transaction on a database that isn't being looked at in the background starts that first.
  def handle_event({:call, _from} = type, {_codec, {:transaction, _, _, _}} = content, state, %{ticking: false} = data)
      when state in [:holding, :writing] do
    {:keep_state, %{data | ticking: true}, [{{:timeout, :renew}, @renew_every, nil}, {:next_event, type, content}]}
  end

  def handle_event({:call, _from} = type, {_codec, {:transaction, schema, fun, at_least}} = content, state, data) do
    data = %{data | used: System.monotonic_time(:millisecond)}

    transact(
      {type, content},
      state,
      data,
      fn db ->
        migrate(db, schema)
        fun.(db)
      end,
      at_least
    )
  end

  def handle_event({:call, _from} = type, {_codec, {:schedule, jobs, _fire, now}} = content, state, data),
    do: transact({type, content}, state, data, &Database.Timers.due(&1, jobs, now))

  # What the look in the background found. One that finds another server took the lease has it lose it now.
  def handle_event(:info, {ref, renewal}, state, %{renewing: %Task{ref: ref}} = data) do
    Process.demonitor(ref, [:flush])

    case renewed(renewal, %{data | renewing: nil}) do
      {:lost, data} when state in [:holding, :writing] -> lost(data, "as it found looking at the log")
      {_ok_or_lost, data} -> {:keep_state, data}
    end
  end

  # What logging a transaction's write found: it's in the bucket, and the transaction is answered; another server wrote
  # the log's next entry first, so the lease is theirs; or the bucket couldn't be reached, so the transaction is told
  # it may still be done and the copy, which holds it, thrown away, as whether it got there only the log says.
  def handle_event(:info, {ref, wrote}, :writing, %{writing: %{task: %Task{ref: ref}} = writing} = data) do
    Process.demonitor(ref, [:flush])
    data = %{data | writing: nil}
    cancel = {{:timeout, :written}, :cancel}

    case wrote do
      :ok ->
        unpin(data.reader)
        checkpoint(data.db)
        logged = %{data | number: data.number + 1, logged: data.logged + writing.pages, pages: writing.size}
        {data, actions} = writing.event |> done(writing.ran, logged) |> vacuuming()
        {:next_state, :holding, data, [cancel | actions]}

      taken when taken in [:exists, :gone] ->
        lost(data, "and the write it hadn't answered with it", [cancel | next(writing.event)])

      {:unreached, why} ->
        unwritten(writing.event, data, why, [cancel])
    end
  end

  def handle_event({:timeout, :written}, nil, :writing, %{writing: writing} = data) do
    {_event, data} = abandon(data)
    unwritten(writing.event, data, "the bucket hasn't answered its write for #{System.monotonic_time(:millisecond) - writing.began} ms")
  end

  def handle_event({:timeout, :written}, nil, _state, _data), do: :keep_state_and_data

  # Its server said what it is, or another server came or went or said what it is: a lease on a server that isn't
  # ready goes to one that is (`yields?/1`), once a write being logged is done. One stopping that no other ready server
  # may take it from keeps it meanwhile, and answers what it took with it as it stops, handing it on only once its
  # process ends (`terminate/3`); one whose next build takes over from it keeps it throughout (`OneCore.Placement`).
  def handle_event(:info, told, :writing, _data) when told in [:status, :seen], do: {:keep_state_and_data, :postpone}

  def handle_event(:info, told, :holding, data) when told in [:status, :seen] do
    if yields?(data),
      do: {:next_state, {:following, nil}, hand_on(close(data, :keep))},
      else: :keep_state_and_data
  end

  # And the one it follows may have handed it on since: the next call has the log read first, where by what that one
  # says it would have (`handed_on?/2`).
  def handle_event(:info, :seen, {:following, _server}, data), do: {:keep_state, %{data | checked: nil}}

  def handle_event(:info, _message, _state, _data), do: :keep_state_and_data

  # The copy is repacked, as a write that logs every page of the file once, which a snapshot follows. A connection that
  # only reads keeps the copy as it was meanwhile. One SQLite couldn't repack, as for want of disk, only has the snapshot
  # kept as it is, and the next after as many pages again.
  def handle_event(:internal, :vacuum, :holding, data) do
    Logger.info("#{data.artifact.prefix}: repacks its copy of #{File.stat!(file(data)).size} bytes")
    pin(data.reader)

    case sqlite(data.db, "vacuum") do
      {:ok, _} ->
        committed({:info, :vacuumed}, :holding, data, {:ok, nil})

      {:error, why} ->
        Logger.warning("#{data.artifact.prefix}: couldn't repack its copy: #{inspect(why)}")
        unpin(data.reader)
        checkpoint(data.db)
        {:keep_state, keep_snapshot(data)}
    end
  end

  def handle_event(:internal, :vacuum, _state, _data), do: :keep_state_and_data

  # It looks at the log in the background while it's in use, and stops once it hasn't been for `@renewed_while`, when
  # what its last look found is too old to go by.
  def handle_event({:timeout, :renew}, nil, state, data) do
    if state in [:holding, :writing] and System.monotonic_time(:millisecond) - data.used < @renewed_while,
      do: {:keep_state, renew(data), {{:timeout, :renew}, @renew_every, nil}},
      else: {:keep_state, %{data | ticking: false, unreached: nil}}
  end

  # A server stopping as it was asked to hands on the lease it holds, if it hasn't yet (`yields?/1`), unless its next
  # build is taking over from it (`OneCore.Placement.returning?/1`): that one answers by the same key, so the log names
  # it already, and it holds the lease at once from the copy kept here, with no entry written and nobody else taking
  # it meanwhile. Its copy is kept where it's the log's (`close/2`), as it is between transactions where it was asked
  # to stop: not where it's writing, as it holds a write the log may not have, nor where what it ran raised partway.
  @impl true
  def terminate(why, state, data) do
    {_event, data} = abandon(data)
    asked = why in [:normal, :shutdown] or match?({:shutdown, _}, why)
    data = close(data, if(state == :holding and asked, do: :keep))
    returning = OneCore.Placement.returning?(OneCore.Release.status())
    if state in [:holding, :writing] and asked and why != :normal and not returning, do: hand_on(data)
  end

  # Hands on the lease, its copy closed first, so it answers nothing from it after: the log's next entry names nobody,
  # unless the bucket hasn't answered that within `@handed_within`, when nobody could take the lease anyway. One that has
  # lost the lease meanwhile writes nothing.
  defp hand_on(data) do
    {artifact, number} = {data.artifact, data.number + 1}
    handing = Task.async(fn -> Log.write(artifact, number, %{server: nil}) end)

    wrote =
      case Task.yield(handing, @handed_within) || Task.shutdown(handing, :brutal_kill) do
        {:ok, wrote} -> wrote
        {:exit, why} -> Exception.format_exit(why)
        nil -> "the bucket hasn't answered for #{@handed_within} ms"
      end

    Logger.info("#{data.artifact.prefix}: handing its lease on at #{number}: #{wrote}")
    data
  end

  # A database open under an earlier version of this module carries on open under this one, in the state it was in,
  # with what this one keeps that that one didn't at its default. One opened by another build of `Sqlite` is opened
  # with this version's, and closed with that one's, which is still loaded now.
  @impl true
  def code_change(_vsn, state, data, _extra) do
    # One started by a version before it handed its lease on hears its server stopping from now on (`init/1`).
    Process.flag(:trap_exit, true)
    Registry.unregister(OneCore.Waiting, :status)
    Registry.register(OneCore.Waiting, :status, nil)
    Registry.unregister(OneCore.Waiting, :seen)
    Registry.register(OneCore.Waiting, :seen, nil)
    data = struct(__MODULE__, Map.from_struct(data))
    data = if match?({sqlite, _db} when sqlite != Sqlite, data.db), do: reopened(data), else: data
    {:ok, state, if(data.db && is_nil(data.reader), do: %{data | reader: reader(file(data))}, else: data)}
  end

  # Opened before it's closed, so SQLite keeps its write-ahead log: the last connection to close empties it into the
  # file.
  defp reopened(%{db: {sqlite, db}} = data) do
    opened = connected(file(data))
    sqlite.close(db)
    with {sqlite, reader} <- data.reader, do: sqlite.close(reader)
    %{data | db: opened, reader: reader(file(data))}
  end

  # Runs `work` with the database in a transaction, for `event`, which is answered once what it changed is in the
  # bucket (`done/3`). One that changed nothing, raised or not, is answered from the copy at once, as of the entry it's
  # at, unless its caller has seen a newer one or asked for the latest, `at_least` (`Rules.answers/2`): then the log's
  # next entry is looked at first. While writing the copy is read by the connection that only reads, so one that
  # raised for writing, as SQLite says (`SQLITE_READONLY`), waits, with nothing it did kept, to run again once written,
  # which is the state it changes to next, as one that would look does; one that raised for anything else is answered
  # with that now. The rest of what `data` changed for it is left as it was, for then.
  defp transact(event, state, data, work, at_least \\ nil) do
    transacted(event, state, data, work, at_least)
  rescue
    unreachable in OneCore.Edge.Unreachable -> reraise unreachable, __STACKTRACE__
    error -> failed(event, data, error, __STACKTRACE__)
  end

  # One run while holding has the connection that only reads keep the copy as it was before it, in case it writes.
  defp transacted(event, state, data, work, at_least) do
    case {answers(data, at_least), state} do
      {:look, :writing} ->
        {:keep_state, data, :postpone}

      {:look, :holding} ->
        case looked(data, caught_up(data), at_least) do
          :current -> committed(event, state, data, run(data.db, work, data.reader))
          :lost -> lost(data, "so it didn't run a transaction", next(event))
          {:unreached, why} -> refused(event, data, why)
        end

      {:now, :writing} ->
        committed(event, state, data, run(data.reader, work))

      {:now, :holding} ->
        committed(event, state, data, run(data.db, work, data.reader))
    end
  end

  defp committed(event, state, data, ran) do
    case {if(state == :holding, do: changed(data, ran)), read_only?(ran)} do
      {nil, true} when state == :writing -> {:keep_state, data, :postpone}
      {nil, _read_only} -> answered(event, ran, data)
      {changed, _read_only} -> write(event, ran, data, changed)
    end
  end

  # What a transaction run while holding changed (`Log.changed/1`), or `nil`, once the connection that only reads has
  # let go of the copy as it was before it. One that raised changed nothing, though SQLite may have put some of its
  # pages in its write-ahead log before it rolled back, which is emptied.
  defp changed(data, {:raised, _kind, _reason, _stacktrace}) do
    unpin(data.reader)
    checkpoint(data.db)
    nil
  end

  defp changed(data, _ran) do
    changed = Log.changed(file(data))
    if is_nil(changed), do: unpin(data.reader)
    changed
  end

  defp next({type, content}), do: [{:next_event, type, content}]

  # The bucket didn't answer a look a transaction needed: it's refused, saying only that its app couldn't be reached
  # (`Database.transaction/3`), and why goes to this server's log.
  defp refused(event, data, why) do
    Logger.warning("#{data.artifact.prefix}: refused a transaction, as it couldn't look at its log: #{why}")
    {:keep_state, data, reply(event, :unreached)}
  end

  defp reply({{:call, from}, _content}, answer), do: [{:reply, from, answer}]
  defp reply({:info, _message}, _answer), do: []

  # A transaction whose write the bucket didn't answer may still get there, so it's answered `:ambiguous`, as
  # CockroachDB's ambiguous result is: whoever asked is told it's taking longer, and isn't to do it again
  # (`Database.transaction/3`), and why goes to this server's log. Its copy holds that write, so it's thrown away, and
  # the log read again, which says whether it got there.
  defp unwritten(event, data, why, actions \\ []) do
    Logger.warning("#{data.artifact.prefix}: didn't answer a transaction, as the bucket didn't answer its write: #{why}")
    looking(close(data), actions ++ reply(event, :ambiguous))
  end

  defp read_only?({:raised, :error, error, _stacktrace}) when is_exception(error), do: Exception.message(error) =~ @read_only
  defp read_only?(_ran), do: false

  # This server's own work on the database failed, not the app's (`run/2` answers that): its lease is handed on, and
  # a call is answered with what failed, to be asked of whoever takes the lease. Not reaching the bucket isn't this:
  # nothing could be handed on then, and nobody else would reach it either.
  # A write being logged is given up on with it.
  defp failed(event, data, error, stacktrace) do
    {writing, data} = abandon(data)
    abandoned = if writing, do: reply(writing, :ambiguous), else: []
    {:next_state, {:following, nil}, hand_on_failed(data, error), abandoned ++ reply(event, {:raised, :error, error, stacktrace})}
  end

  # Its copy is thrown away, which may fail too where files can't be opened, and is made anew where it's opened next:
  # then the log's next entry names nobody, as a server stopping writes it, in a process of its own, which nothing waits
  # for: this server takes no lease for `@failed_for` meanwhile, and of it and another server taking the lease, only one
  # writes that entry.
  defp hand_on_failed(data, error) do
    data =
      try do
        close(data)
      rescue
        _closing -> %{data | db: nil}
      end

    {prefix, artifact, number} = {data.artifact.prefix, data.artifact, data.number + 1}
    Logger.error("#{prefix}: this server's copy failed (#{Exception.message(error)}), so it hands its lease on at #{number}")

    Task.start(fn ->
      try do
        Log.write(artifact, number, %{server: nil})
      catch
        kind, reason -> Logger.warning("#{prefix}: didn't hand its lease on at #{number}: #{Exception.format_banner(kind, reason)}")
      end
    end)

    %{data | failed: System.monotonic_time(:millisecond)}
  end

  defp failed?(%{failed: nil}), do: false
  defp failed?(%{failed: at}), do: System.monotonic_time(:millisecond) - at < @failed_for

  defp answered(event, ran, data) do
    {data, actions} = event |> done(ran, data) |> vacuuming()
    {:keep_state, data, actions}
  end

  # What a transaction gave, once that's safe to say, and what follows from it: a call that asked is answered, and the
  # jobs a schedule found due, marked as run by then, are called, each in a process of its own, which a server stopping
  # waits for (`OneCore.Jobs.drain/1`). A database is kept as a snapshot once its log is long enough.
  # A transaction's answer says the log's entry the copy was at, which it's as of (`OneCore.Call.seen/3`).
  defp done({{:call, from}, {_codec, {:transaction, _schema, _fun, _at_least}}}, ran, data) do
    {snapshot(data, ran), [{:reply, from, with({:ok, result} <- ran, do: {:ok, result, data.number})}]}
  end

  defp done({{:call, from}, {_codec, {:schedule, _jobs, fire, _now}}}, {:ok, due} = ran, data) do
    for {_job, _at, called} <- due, do: OneCore.Jobs.run(fn -> fire.(called) end)
    {snapshot(data, ran), [{:reply, from, :ok}]}
  end

  defp done({{:call, from}, {_codec, {:schedule, _jobs, _fire, _now}}}, raised, data),
    do: {data, [{:reply, from, raised}]}

  defp done({:info, _message}, ran, data), do: {snapshot(data, ran), []}

  # A copy found to be mostly free pages at the time of a snapshot (`snapshot/2`) is repacked first, by an event of its own.
  defp vacuuming({%{vacuum: true} = data, actions}), do: {%{data | vacuum: false}, [{:next_event, :internal, :vacuum} | actions]}
  defp vacuuming(done), do: done

  # Another server wrote the log's next entry: the lease is theirs, and what this one committed to its copy since
  # is thrown away with it, a write being logged too. An event in `actions` is handled again where it is now, which for
  # a call is with who holds it.
  defp lost(data, what, actions \\ []) do
    Logger.info("#{data.artifact.prefix}: lost its lease, #{what}")
    {writing, data} = abandon(data)
    data = close(data)
    looking(data, actions ++ if(writing, do: next(writing), else: []), looks(data))
  end

  # Reads the log in a process of its own, by `look/2` or as `read` does, which is given what to call once the bucket
  # has answered its first read.
  defp looking(data, actions \\ [], read \\ nil),
    do: {:next_state, :looking, in_task(data, read || looks(data)), [{:state_timeout, @renew_within, :unreached} | actions]}

  defp in_task(data, read) do
    lease = self()

    task =
      Task.async(fn ->
        try do
          read.(fn -> send(lease, {:reached, self()}) end)
        catch
          kind, reason -> {:unreached, Exception.format_banner(kind, reason)}
        end
      end)

    %{data | looking: task}
  end

  # Looks at the log (`look/2`), for `data`.
  defp looks(data), do: fn reached -> {:ok, look(data, reached)} end

  # A take-over waiting on the log being read is answered `answer`.
  defp told(%{taking: nil}, _answer), do: []
  defp told(%{taking: from}, answer), do: [{:reply, from, answer}]

  defp moved({state, data}, actions), do: {:next_state, state, data, actions}

  # Runs `work` with the database in a transaction: `{:ok, result}` once it's committed to the copy, or
  # `{:raised, kind, reason, stacktrace}` if it raised, with nothing kept. It's a savepoint, which is a transaction of
  # its own on a connection that's in none, and on the one that only reads, which is in one while a write is being
  # logged, a part of that. With `pinned`, that connection is put in one first, which keeps the copy as it was before.
  defp run(db, work, pinned \\ nil) do
    if pinned, do: pin(pinned)
    {:ok, _} = sqlite(db, "savepoint run")

    try do
      result = work.(db)
      with {:error, why} <- sqlite(db, "release run"), do: raise(why)
      {:ok, result}
    catch
      kind, reason ->
        {:ok, _} = sqlite(db, "rollback to run")
        {:ok, _} = sqlite(db, "release run")
        {:raised, kind, reason, __STACKTRACE__}
    end
  end

  # A read transaction begun on the connection that only reads keeps the copy as it is now for it, whatever's
  # committed after, until it ends: SQLite's write-ahead log keeps each reader's snapshot.
  defp pin(reader) do
    {:ok, _} = sqlite(reader, "begin")
    {:ok, _} = sqlite(reader, "select count(*) from sqlite_master")
  end

  defp unpin(reader), do: {:ok, _} = sqlite(reader, "commit")

  # Reads the log: following the server it names, or holding with the database opened if it names this one.
  # `reached` is called once the bucket has answered its first read. It's a span, `database catch up`, of how long that
  # took from the bucket and what it came to, so a server that takes a database over says how long it was out of it.
  defp look(data, reached \\ fn -> :ok end) do
    tracer = :opentelemetry.get_application_tracer(__MODULE__)

    :otel_tracer.with_span(tracer, "database catch up", %{attributes: %{"one.app" => app(data.artifact)}}, fn span ->
      {state, _data} = result = read(data, reached)
      :otel_span.set_attribute(span, "one.outcome", if(state == :holding, do: "hold", else: "follow"))
      result
    end)
  end

  defp read(data, reached) do
    kept = kept(data)
    snapshot = Log.snapshot(data.artifact)
    reached.()
    from = Rules.from(kept && elem(kept, 0), snapshot)
    kept = if kept && elem(kept, 0) == from, do: kept

    case Log.since(data.artifact, from) do
      # The log moved on past the entries after `from` as they were read, and they're removed (`Database.Log`).
      :gone ->
        read(data, reached)

      entries ->
        last = List.last(entries) || Log.entry(data.artifact, from)
        :otel_span.set_attribute(:otel_tracer.current_span_ctx(), "one.copy", if(kept, do: "kept", else: "snapshot"))
        read(data, reached, {from, kept}, entries, last)
    end
  end

  # A kept copy whose entry the log doesn't have is of a log that's gone since, as one brought back from a backup
  # older than it: it's thrown away, and the log read from its snapshot.
  defp read(data, reached, {_from, {_number, _logged}}, [], nil) do
    File.rm_rf!(data.folder)
    read(data, fn -> :ok end)
  end

  defp read(data, reached, {from, _kept} = opening, entries, last) do
    data = %{data | number: from + length(entries)}

    takes = takes(data) == true and not failed?(data)

    case said(data, :found, [last && entry(last, data.number), data.server, takes], Rules.found(last, data.server, takes)) do
      # The entry it wrote is the log's newest, so what it read and that entry are the database: it isn't read again.
      :take ->
        case take(data, if(last, do: "handed_on", else: "free")) do
          :ok -> hold(%{data | number: data.number + 1}, opening, entries ++ [%{server: data.server}])
          _taken -> look(data)
        end

      :hold ->
        hold(data, opening, entries)

      {:follow, server} ->
        if server, do: Logger.info("#{data.artifact.prefix}: its lease is held by #{server}")
        {{:following, server}, data}
    end
  end

  # Reads what was logged after the last entry it read, as the server it follows, `server`, didn't run a call passed on to
  # it, `why`: `:unrun` where none of the others ran a call this one passed on, as it leaves the lease to another that
  # didn't take it (`Database.transaction/3`), `:cannot_run` where it answered that it would pass
  # it on in turn, `:unanswered` where neither this server nor another it asked, the relay at the network's address among them, reached it, and `:alone` where this one
  # couldn't and had no other to ask, or `:relayed` where the relay at the network's address still reached it meanwhile (`Database.transaction/3`). If it handed the lease on,
  # this server takes it; if the log names nobody after it, this server takes it, unless it's `:relayed` and that server
  # took it from this one; and otherwise it has learnt who holds it now. Only what was logged after the last entry it
  # read is read, which is one request. One that isn't up, or is stopping, takes nothing, and says so. Gives `{answer, {state, looked}}`.
  defp taken(data, server, why, reached) do
    read = Log.since(data.artifact, data.number)
    reached.()

    # The log moved on past the last entry it read, and the entries after it are removed (`Database.Log`).
    if read == :gone, do: {:ok, look(data)}, else: taken_after(data, server, why, read)
  end

  defp taken_after(data, server, why, entries) do
    data = %{data | number: data.number + length(entries)}
    kept = {{:following, server}, data}

    {takes, failed} = {takes(data), failed?(data)}
    given = [Enum.with_index(entries, &entry(&1, data.number - length(entries) + &2 + 1)), server, why, data.server, takes, failed]

    case said(data, :taken, given, Rules.taken(entries, server, why, data.server, takes, failed)) do
      :take when entries == [] and not is_nil(server) ->
        if why == :unready,
          do: Logger.info("#{data.artifact.prefix}: #{server}, which holds its lease, isn't ready, so this server takes it"),
          else: Logger.info("#{data.artifact.prefix}: #{server}, which holds its lease, didn't run a call passed to it")

        take(data, if(why == :unready, do: "unready", else: "unanswered"))
        {:ok, look(data)}

      :take ->
        take(data, if(List.last(entries), do: "handed_on", else: "free"))
        {:ok, look(data)}

      {:follow, holder} ->
        Logger.info("#{data.artifact.prefix}: its lease is held by #{holder}")
        {:ok, {{:following, holder}, data}}

      :look ->
        {:ok, look(data)}

      refused ->
        {refused, kept}
    end
  end

  # Whether this server takes the lease, `true`, or why not: `:stopping`, as it hands on what it holds, `:not_active`,
  # as the edge names another the network's active server (`OneCore.Servers.active?/0`), or `:not_up`,
  # as it isn't up (`OneCore.Server.up?/0`), or the relay says it isn't ready, as one it judges overloaded isn't
  # (`OneCore.Placement`).
  defp takes(data) do
    cond do
      OneCore.Release.status()["server_daemon_status"] == "stopping" -> :stopping
      OneCore.Servers.active?() == false -> :not_active
      placed(data, nil) |> Enum.member?(data.server) -> true
      true -> :not_up
    end
  end

  # Whether this server hands the lease it holds on: it isn't ready, and another that may hold it is.
  defp yields?(data), do: not_kept?(data, data.server)

  # Whether the server whose key is `holder`, which holds the lease as this one last read the log, isn't to keep it
  # (`OneCore.Placement.place/3`): it isn't ready, as the relay says, and another that may hold it is. It hands it on
  # itself where it can, and where it's frozen or stuck, the next call takes it from it at once, rather than waiting
  # for it: the log's next entry is the fencing token, so whatever it writes late is refused (`Database.Log`).
  defp handed_on?(data, holder), do: not_kept?(data, holder)

  defp not_kept?(data, holder) do
    placed = placed(data, holder)
    placed != [] and holder not in placed
  end

  # Where the lease goes, of the servers that may hold it, where it's at `holder` (`OneCore.Placement.place/3`).
  # Said as what it's given or decides changes, as it's asked on every call a follower passes on.
  defp placed(data, holder) do
    servers = opening(data, OneCore.Apps.servers())
    ready = OneCore.Apps.standing(servers, holder)
    placed = OneCore.Placement.place(servers, ready, holder)
    if Process.put({:placed, holder}, {servers, ready, placed}) != {servers, ready, placed}, do: said(data, :place, [servers, ready, holder], placed), else: placed
  end

  # How long what's read of who holds an encrypted database's keys is kept, in milliseconds: as long as a server that
  # holds none looks again at what it was handed (`Encryption.Keys`).
  @keys_for 10_000

  # Of `servers`, which may hold the lease, those that open the database. Where it's encrypted (it's open here under
  # its keys' codec), only those its owner's passkey handed its keys, as `Encryption.chosen/1` reads them: another that
  # acts for them, as the network's server does, can't open it, so it failed to, and handed the lease on, with errors.
  defp opening(%{artifact: %{codec: nil}}, servers), do: servers

  defp opening(%{artifact: artifact}, servers) do
    now = System.monotonic_time(:millisecond)

    held =
      case Process.get({__MODULE__, :keys}) do
        {at, held} when now - at < @keys_for ->
          held

        _ ->
          held =
            with {:ok, json, _tag} <- OneCore.Artifact.read(%{artifact | codec: nil}, "keys/chosen"),
                 do: json |> JSON.decode!() |> Map.fetch!("slots") |> Map.keys()

          Process.put({__MODULE__, :keys}, {now, held})
          held
      end

    if is_list(held), do: Enum.filter(servers, &(&1 in held)), else: servers
  end

  # Writing the log's next entry is taking the lease. If another server wrote it first, the lease is theirs. A lease
  # this server took is said as a number of its app's, with why: `free`, as nobody held it, `handed_on`, as its holder
  # stopped and said so, or `unanswered`, as its holder didn't run a call passed to it (Telemetry's
  # `one.database.lease.moves`). Gives what the write did: `:ok` where it took it.
  defp take(data, why) do
    wrote = Log.write(data.artifact, data.number + 1, %{server: data.server})
    Logger.info("#{data.artifact.prefix}: taking its lease at #{data.number + 1}: #{wrote}")
    if wrote == :ok, do: Counter.add(:"one.database.lease.moves", 1, %{"one.app" => app(data.artifact), "one.reason" => why})
    wrote
  end

  # Opens the database this server holds the lease of: the log's `entries` after `from`, on the copy it kept at that
  # entry, `kept`, or on the snapshot there.
  defp hold(data, {from, kept} = opening, entries) do
    Logger.info("#{data.artifact.prefix}: holds its lease, from #{if kept, do: "its copy", else: "snapshot"} #{from} and the log to #{data.number}")
    open(data, opening, entries)
  end

  @doc """
  Makes what a lease is measured by, OpenTelemetry's instruments, where they aren't yet: how long a call waited on
  another server holding it (`Database.transaction/3`), and how often it moved here. A meter that can't say which it
  has, as the API's own with no SDK, in an untrusted app's sandbox, has them made, which makes nothing.
  """
  def measures do
    {module, _} = meter = :opentelemetry_experimental.get_meter(:opentelemetry.get_application_scope(__MODULE__))

    if not function_exported?(module, :lookup_instrument, 2) or
         :otel_meter.lookup_instrument(meter, :"one.database.looks") == :undefined do
      Counter.create(:"one.database.lease.moves", %{description: "A database's lease that moved to this server, and why"})

      Counter.create(:"one.database.looks", %{
        description: "A transaction that looked at its database's log before it ran, why, and what it found"
      })

      Histogram.create(:"one.database.lease.wait", %{
        unit: :ms,
        description: "How long a call waited on the server holding its database's lease before this one took it",
        advisory_params: %{explicit_bucket_boundaries: OneCore.Otlp.buckets()}
      })
    end
  end

  @doc "Says how long a call waited on another server holding its database's lease, in milliseconds."
  def waited(ms, attributes), do: Histogram.record(:"one.database.lease.wait", ms, attributes)

  @doc "The app whose database `artifact` is, by the name it goes by: `permissions` of `network/own/permissions/`."
  def app(artifact) do
    case Regex.run(~r{(?:^|/)(?:own|apps)/([^/]+)}, artifact.prefix) do
      [_, app] -> app
      nil -> artifact.prefix
    end
  end

  # The copy is the one it kept, with what the log has after it, where it kept one (`close/2`), and is otherwise made
  # anew: one left by an earlier run that it didn't keep may hold what was never in the bucket. Another run of this
  # server on the same machine, as the build taking over from it is, may claim the kept one first, by moving it: then
  # it reads the log again. One this server can't make, as one out of files can't, has its lease handed on
  # (`failed/4`).
  defp open(data, {from, kept}, entries) do
    claimed = file(data) <> ".kept"

    cond do
      kept && File.rename(kept_file(data, kept), claimed) != :ok ->
        look(data)

      kept ->
        for name <- File.ls!(data.folder), name != Path.basename(claimed), do: File.rm_rf!(Path.join(data.folder, name))
        File.rename!(claimed, file(data))
        :ok = Log.apply_entries(entries, file(data))
        {:holding, opened(data, entries, elem(kept, 1))}

      true ->
        File.rm_rf!(data.folder)
        File.mkdir_p!(data.folder)

        case Log.restore(data.artifact, from, entries, file(data)) do
          :ok -> {:holding, opened(data, entries, 0)}
          :gone -> look(data)
        end
    end
  rescue
    unreachable in OneCore.Edge.Unreachable -> reraise unreachable, __STACKTRACE__
    error -> {{:following, nil}, hand_on_failed(data, error)}
  end

  # It writes at once: whatever another server that held the lease answers from its copy meanwhile is the database
  # as the log had it, and what it'd write the log refuses. `logged` is the pages logged before `entries` since the
  # last snapshot.
  defp opened(data, entries, logged) do
    logged = logged + Enum.sum_by(entries, &max(length(Map.get(&1, :pages, [])), 1))
    %{data | db: connected(file(data)), reader: reader(file(data)), logged: logged}
  end

  # The copy this server kept as it handed the lease on (`close/2`), as `{number, logged}`: the log's entry it's the
  # database as of, and the pages logged since the snapshot before it. `nil` with none.
  defp kept(data) do
    data.folder
    |> Path.join("kept-*-*.sqlite")
    |> Path.wildcard()
    |> Enum.map(fn path -> path |> Path.basename(".sqlite") |> String.split("-") |> tl() |> Enum.map(&String.to_integer/1) |> List.to_tuple() end)
    |> Enum.max(fn -> nil end)
  end

  defp kept_file(data, {number, logged}), do: Path.join(data.folder, "kept-#{number}-#{logged}.sqlite")

  # The copy's second connection, which only reads: what's answered while a write is being logged.
  defp reader(file) do
    reader = connected(file)
    {:ok, _} = sqlite(reader, "pragma query_only = on")
    reader
  end

  # The bucket is what keeps a write, so SQLite needn't wait for the disk. Its write-ahead log is emptied here
  # after each transaction, never by SQLite itself.
  defp connected(file) do
    {:ok, db} = Sqlite.open(file)
    db = {Sqlite, db}

    for pragma <- ["journal_mode = wal", "synchronous = off", "wal_autocheckpoint = 0"],
        do: {:ok, _} = sqlite(db, "pragma " <> pragma)

    db
  end

  defp sqlite({sqlite, db}, sql), do: sqlite.query(db, sql, [])

  # Logs what the transaction `event` changed, which SQLite's write-ahead log holds, as the log's next entry, in a
  # process of its own, which answers `:ok`, `:exists` where another server wrote that entry first, or `{:unreached,
  # why}`; and the transaction is answered once it's there. One the bucket hasn't answered within `@written_within`
  # is answered as taking longer.
  defp write(event, ran, data, {size, pages}) do
    began = System.monotonic_time(:millisecond)
    {artifact, number, entry} = {data.artifact, data.number + 1, %{server: data.server, size: size, pages: pages}}

    task =
      Task.async(fn ->
        try do
          Log.write(artifact, number, entry)
        catch
          kind, reason -> {:unreached, Exception.format_banner(kind, reason)}
        end
      end)

    writing = %{task: task, event: event, ran: ran, began: began, size: size, pages: length(pages)}
    within = @written_within + div(Enum.sum_by(pages, &byte_size(elem(&1, 1))), 1000)
    {:next_state, :writing, %{data | writing: writing}, {{:timeout, :written}, within, nil}}
  end

  # The write being logged is given up on, and its transaction, `{event, data}`: whatever it sent may still get there,
  # which only the log says.
  defp abandon(%{writing: nil} = data), do: {nil, data}

  defp abandon(%{writing: writing} = data) do
    Task.shutdown(writing.task, :brutal_kill)
    {writing.event, %{data | writing: nil}}
  end

  # Says how often a transaction looked at the log before it ran, and what it found (Telemetry's
  # `one.database.looks`): `latest` where it asked for the latest, `behind` where its caller had seen a newer entry.
  # Whether a transaction is answered from the copy at once (`Rules.answers/2`), said where it looks first.
  defp answers(data, at_least) do
    with :look <- Rules.answers(data.number, at_least), do: said(data, :answers, [data.number, at_least], :look)
  end

  # What a look in the background found (`Rules.renewed/4`), said where another took the lease, or the bucket wasn't
  # reached: free, stale or its own write is every look while it's in use.
  defp renewed_by_rule({number, entry} = renewal, data) do
    given = [{number, entry && entry(entry, number + 1)}, data.number, data.server, data.writing != nil]

    case Rules.renewed(renewal, data.number, data.server, data.writing != nil) do
      :lost -> said(data, :renewed, given, :lost)
      {:unreached, _why} = unreached -> said(data, :renewed, given, unreached)
      found -> found
    end
  end

  # A log entry as it's said: whom it names, and its number, never what it holds, which a rule doesn't read either
  # (`Rules`); `{:unreached, why}` with no why, which can name the bucket's objects.
  defp entry({:unreached, _why}, _number), do: {:unreached, "unreached"}
  defp entry(:gone, _number), do: :gone
  defp entry(entry, number), do: %{server: entry[:server], number: number}

  # Says what a rule of `Rules` was given and decided, as the event `database lease <rule>` of a span `database
  # lease`, so `apps/database/server/checks/lease.exs trace-validation` runs it again through the same rules: the database as a
  # hash of where it's kept, and entries by whom they name and their number (`entry/2`), never what they hold. Gives
  # what it decided.
  defp said(data, rule, given, decided) do
    attributes = %{
      "one.app" => app(data.artifact),
      "one.database" => :crypto.hash(:sha256, data.artifact.prefix) |> binary_part(0, 6) |> Base.encode16(case: :lower),
      "one.lease.given" => given |> :erlang.term_to_binary() |> Base.encode64(),
      "one.lease.decided" => inspect(with({:unreached, _why} <- decided, do: {:unreached, "unreached"}))
    }

    :otel_tracer.with_span(:opentelemetry.get_application_tracer(__MODULE__), "database lease", %{attributes: Map.take(attributes, ["one.app"])}, fn span ->
      :otel_span.add_event(span, "database lease #{rule}", attributes)
    end)

    decided
  end

  defp looked(data, found, at_least) do
    outcome = with {:unreached, _why} <- found, do: :unreached
    why = if at_least == :latest, do: "latest", else: "behind"
    Counter.add(:"one.database.looks", 1, %{"one.app" => app(data.artifact), "one.reason" => why, "one.outcome" => to_string(outcome)})
    found
  end

  # Looks at the log's next entry, begun now, after whatever asked for it, and waits up to `@renew_within` for the
  # bucket's answer (`Rules.caught_up/1`): free, so the copy is the database as the look began; written, by another
  # server, which took the lease; or `{:unreached, why}`. A look under way in the background may have begun before
  # its caller saw a newer entry, so it isn't waited on.
  defp caught_up(%{artifact: artifact, number: number}) do
    task =
      Task.async(fn ->
        try do
          Log.next(artifact, number)
        catch
          kind, reason -> {:unreached, Exception.format_banner(kind, reason)}
        end
      end)

    case Task.yield(task, @renew_within) || Task.shutdown(task, :brutal_kill) do
      {:ok, entry} -> said(%{artifact: artifact, number: number}, :caught_up, [entry && entry(entry, number + 1)], Rules.caught_up(entry))
      {:exit, why} -> {:unreached, Exception.format_exit(why)}
      nil -> {:unreached, "the bucket hasn't answered for #{@renew_within} ms"}
    end
  end

  # Looks at the log's next entry in a process of its own, unless it's being looked at already: `renewing` is that
  # task, which answers with the number of the last entry this server had read, and the entry, `{:unreached, why}`
  # where the bucket couldn't be read.
  #
  # The network's active server doesn't look again in an epoch it has looked in already: only it takes a lease while
  # the edge names it (`takes/1`), so none is taken from it till the epoch moves (`OneCore.Servers.active/0`). It looked
  # at every database's next entry every 2 s otherwise, the most of the bucket's reads (PTC, 4 Dec: 38k an hour).
  defp renew(%{renewing: nil, artifact: artifact, number: number} = data) do
    epoch = if OneCore.Servers.active?() == true, do: OneCore.Servers.active()["epoch"]

    if epoch != nil and epoch == data.looked_in do
      data
    else
      task =
        Task.async(fn ->
          try do
            {number, Log.next(artifact, number)}
          catch
            kind, reason -> {number, {:unreached, Exception.format_banner(kind, reason)}}
          end
        end)

      %{data | renewing: task, renewing_in: epoch}
    end
  end

  defp renew(data), do: data

  # What a look in the background found (`Rules.renewed/4`): the entry after the last this server read written by
  # another server, which took the lease.
  defp renewed(renewal, data) do
    case renewed_by_rule(renewal, data) do
      {:unreached, why} -> {:ok, %{data | unreached: why}}
      :lost -> {:lost, %{data | unreached: nil}}
      _free_stale_or_writing -> {:ok, %{data | unreached: nil, looked_in: data.renewing_in}}
    end
  end

  # A snapshot is kept once the log since the last one holds as many pages as the database, and at least `@least`,
  # after a transaction that didn't raise, in a process of its own: nothing waits for it, as the log is whole without
  # it, and one that fails is only a longer log to read for whoever opens the database next. A copy that's half free
  # pages or more is repacked first (`handle_event(:internal, :vacuum, ...)`), so that the snapshot, and the file a
  # server opens from it, is as big as what the database holds.
  defp snapshot(%{logged: logged, pages: pages} = data, {:ok, _result}) when logged >= pages and logged >= @least do
    if bloated?(data), do: %{data | vacuum: true}, else: keep_snapshot(data)
  end

  defp snapshot(data, _ran), do: data

  # Whether the copy's free pages are at least half of it and `@least` (https://www.sqlite.org/pragma.html#pragma_freelist_count):
  # SQLite never gives them back to the file but by `VACUUM`, which rewrites it in the least space
  # (https://www.sqlite.org/lang_vacuum.html).
  defp bloated?(%{db: db}) do
    {:ok, [%{"freelist_count" => free}]} = sqlite(db, "pragma freelist_count")
    {:ok, [%{"page_count" => pages}]} = sqlite(db, "pragma page_count")
    free >= @least and free * 2 >= pages
  end

  # It's kept from a copy of the file made here, as it is after that transaction, which the process sends a part at a
  # time and then removes.
  defp keep_snapshot(data) do
    {prefix, artifact, number} = {data.artifact.prefix, data.artifact, data.number}
    copy = Path.join(data.folder, "snapshot-#{number}.sqlite")
    File.cp!(file(data), copy)

    Task.start(fn ->
      try do
        Log.keep(artifact, number, copy)
        Logger.info("#{prefix}: kept snapshot #{number}")
      catch
        kind, reason -> Logger.warning("#{prefix}: didn't keep snapshot #{number}: #{Exception.format_banner(kind, reason)}")
      after
        File.rm(copy)
      end
    end)

    %{data | logged: 0}
  end

  # Moves the write-ahead log's pages into the database file, and empties it for the next transaction.
  defp checkpoint(db) do
    {:ok, [%{"busy" => 0}]} = sqlite(db, "pragma wal_checkpoint(truncate)")
  end

  # Closes the copy, and throws it away, or, with `:keep`, keeps it for when this server holds the lease again, as it
  # does once it's started again (`open/3`): only where it holds the lease and isn't writing, when the copy is the
  # database as the log's entry it's at had it, which its name says. It's on the disk first, as SQLite doesn't wait
  # for it (`connected/1`), so a machine that loses power has no kept copy that isn't.
  defp close(data, keep \\ nil)

  defp close(%{db: nil} = data, _keep), do: data

  defp close(%{db: {sqlite, db}} = data, keep) do
    sqlite.close(db)
    with {sqlite, reader} <- data.reader, do: sqlite.close(reader)

    if keep == :keep do
      {:ok, copy} = :file.open(file(data), [:read, :raw])
      :ok = :file.sync(copy)
      :ok = :file.close(copy)
      File.rename!(file(data), kept_file(data, {data.number, data.logged}))
    else
      File.rm_rf!(data.folder)
    end

    %{data | db: nil, reader: nil}
  end

  defp file(data), do: Path.join(data.folder, "copy.sqlite")

  # The schema's statements this database hasn't run, which SQLite's `user_version` counts.
  defp migrate(db, schema) do
    [%{"user_version" => ran}] = Database.query(db, "pragma user_version")

    if length(schema) > ran do
      for statement <- Enum.drop(schema, ran), do: Database.query(db, statement)
      Database.query(db, "pragma user_version = #{length(schema)}")
    end
  end
end
