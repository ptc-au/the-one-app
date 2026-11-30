defmodule Telemetry.Store do
  @moduledoc """
  Where what's recorded is kept: blobs of the app's own artifact for the network, by the hour they're of, each an OTLP
  export request in its protobuf (`Telemetry.Otlp`), which any OpenTelemetry tool takes as it is:

      curl --data-binary @<blob> -H 'content-type: application/x-protobuf' http://localhost:4318/v1/traces

  - `otlp/<day>/<hour>/<to>-<source>-<bytes>.<signal>` is the exports of `traces`, `metrics` or `logs` that the server
    `source` held until `to`, in nanoseconds since 1970, its own SDK's and its clients' (`Telemetry.Buffer`). A busy
    server writes about two a minute of each, and an idle one none.
  - `otlp/<day>/<hour>/hour-<fold>-<bytes>.<signal>.gz` is a fold's exports of a signal, once their hour is over and
    Alerts has read them (`prune/1`): protobuf's messages put one after the other are one message holding all of
    theirs, so it's still one export request, gzipped as OTLP/HTTP's `content-encoding: gzip` has it (`curl
    --data-binary @<blob> -H 'content-encoding: gzip'`), which is what makes 14 days fit. A fold holds exports no
    other does (`Telemetry.Blobs`): an hour usually has one, and another for each export kept after it. One kept before
    it was gzipped has no `.gz` and is read as it is.
  - `otlp/<day>/<hour>/piece-<at>-<bytes>.rollup` is what a look at the exports that arrived since the one before
    rolled up (`Telemetry.Rollup`), naming the exports it holds. Alerts write one a minute (`piece/2`) and never read
    or change one.
  - `otlp/<day>/<hour>/whole-<fold>-<bytes>.rollup` is a fold's exports rolled up, its pieces put together and any
    export that wasn't in one, naming them (`prune/1`).
  - `otlp/<day>/whole-<at>-<bytes>.rollup` is a day's hours put together, a data point of each metric for each hour
    where the hours had one for each minute, once the day is older than `@fine_days`: what a look over hours reads,
    since reading hundreds of blobs takes longer than a look should.

  What a look over hours reads of an hour is its rollups, never its exports, but for those that aren't rolled up
  yet, which are the last minute's: they're small. A trace whole is read from the blobs of the hours whose rollups
  hold its id.

  Its size is in its name, so listing them says how much is kept. What's older than `days/0`, and the oldest hours
  past `most_bytes/0`, are let go. What was kept before it was OTLP, under `batches/`, isn't read, and is let go as
  it ages.
  """
  require Logger
  require OpenTelemetry.Tracer, as: Tracer
  alias Telemetry.{Alerts, Blobs, Cache, Otlp, Rollup}
  alias OneCore.Artifact

  @days 14
  @most_bytes 256 * 1024 * 1024
  @hour 3_600_000_000_000
  @day 86_400_000_000_000
  # How many days back an hour keeps a rollup for each minute, which a look at a few hours steps through; before it a
  # day is one rollup, an hour a data point.
  @fine_days 2

  @doc "How many days are kept."
  def days, do: @days

  @doc "How many bytes are kept at most."
  def most_bytes, do: @most_bytes

  @doc """
  Keeps an OTLP export request as `name` (`Telemetry.Held.name/4`). One there already is this one, written by an
  earlier try whose answer was lost: a name is a batch's alone.
  """
  def keep(own, name, otlp) when is_binary(otlp), do: if(Artifact.write(own, name, otlp) in [:ok, :exists], do: :ok)

  @doc """
  What `fun` gives of each rollup (`Telemetry.Rollup`) of what's kept of each hour that started after `from`, in
  nanoseconds since 1970, oldest first, as a stream: each hour's as its pieces and exports not rolled up yet make it, or
  its day's where the day is put together. They're read a few at a time, and `fun` is given each there, in the
  process that read it, so what a look over days holds is what `fun` gives, not the rollups. All that `Telemetry.Read`
  reads but a trace whole.
  """
  def read(call, from, fun), do: gathered(call, from, fn {_where, rollup} -> fun.(Rollup.since(rollup, from)) end)

  @doc """
  Every span and log line of the trace `id`, laid flat, from the exports of the hours that started after `from`, in
  nanoseconds since 1970, whose rollups hold its id: no other hour's is read.
  """
  def trace(call, from, id) do
    since = hour(from - @hour)

    held =
      call
      |> gathered(from, fn {_where, rollup} -> for {folder, ids} <- rollup["traces"], folder > since, Rollup.holds?(ids, id), do: folder end)
      |> Enum.concat()
      |> Enum.uniq()

    names = for folder <- held, name <- exported(call, listed(call, folder)), signal(name) in ["traces", "logs"], do: name

    Tracer.with_span "telemetry fetch", %{attributes: %{"one.blobs" => length(names)}} do
      for {name, {:ok, data, _tag}} <- Enum.zip(names, Artifact.read_all(call.own, names)), batch = export(name, data, id), do: batch
    end
  end

  @doc """
  Every span whose name starts with `name`, from the exports of the hours that started after `from`, in nanoseconds
  since 1970, laid flat. An hour's exports are read whole, a few at a time, keeping only those spans.
  """
  def spans(call, from, name) do
    since = hour(from - @hour)

    names =
      for {folder, names} <- listed_days(call, from), hour_folder?(folder), folder > since, blob <- exported(call, names), signal(blob) == "traces",
          do: blob

    names
    |> Enum.chunk_every(8)
    |> Enum.flat_map(fn names ->
      for {_name, batch} <- decoded(call.own, names), span <- batch["spans"], span["start"] >= from, String.starts_with?(span["name"], name), do: span
    end)
  end

  # How many bytes of blobs are read and decoded together, before the ones read are let go of, and how many such groups
  # are read at once.
  @group_bytes 1 * 1024 * 1024
  @groups_at_once 2

  # Each rollup there is of the hours that started after `from`, with where it's from: `{where, rollup}`, an hour's
  # folder or a day's, as a stream. The rollups of an hour are those of its pieces and its whole that hold an export the
  # others don't, and its exports they don't name are rolled up as they're read. Its days and hours are read in groups,
  # each dropped once it's been through, so what a look over days holds is a few blobs, not them all.
  defp gathered(call, from, fun) do
    folders = Tracer.with_span("telemetry list", do: listed_days(call, from))
    since = hour(from - @hour)
    {days, hours} = Enum.split_with(folders, fn {folder, _names} -> day?(folder) end)
    rolled_days = for {day, names} <- Enum.sort(days), whole = latest(names), into: %{}, do: {day, whole}
    hours = for {folder, names} <- Enum.sort(hours), folder > since, not is_map_key(rolled_days, Path.dirname(folder)), do: {folder, names}

    units = Enum.map(rolled_days, fn {day, whole} -> {day, [whole]} end) ++ hours
    units = Enum.sort_by(units, fn {folder, _names} -> folder end)

    units
    |> Enum.chunk_while(
      {[], 0},
      fn {folder, names} = unit, {chunk, size} ->
        size = size + Enum.sum_by(names, &weight/1)
        if size >= @group_bytes, do: {:cont, Enum.reverse([unit | chunk]), {[], 0}}, else: {:cont, {[unit | chunk], size}}
      end,
      fn
        {[], _size} -> {:cont, []}
        {chunk, _size} -> {:cont, Enum.reverse(chunk), []}
      end
    )
    |> Task.async_stream(fn chunk -> chunk |> load_all(call) |> Enum.map(fun) end, max_concurrency: @groups_at_once, timeout: :infinity)
    |> Stream.flat_map(fn {:ok, results} -> results end)
  end

  # What reading a blob takes: its size, but not one that isn't read.
  defp weight(name), do: if(Blobs.current?(name) or Blobs.export?(name), do: bytes(name), else: 0)

  # The rollups of `units`, each a day's whole or an hour's folder and the names kept in it.
  defp load_all(units, call) do
    wholes = for {_folder, names} <- units, name <- names, Blobs.current?(name), do: name
    read = fn _name, data -> Rollup.decode(data) end
    rollups = call |> Cache.read(wholes, read) |> Map.new()

    {days, hours} = Enum.split_with(units, fn {folder, _names} -> day?(folder) end)
    days = for {day, [whole]} <- days, rollup = rollups[whole], do: {day, rollup}

    hours =
      for {folder, names} <- hours do
        chosen = chosen(for name <- names, Blobs.current?(name), rollup = rollups[name], do: {name, rollup})
        {folder, names, chosen}
      end

    unrolled = for {_folder, names, chosen} <- hours, name <- unrolled(names, chosen), do: name
    exports = call |> Cache.read(unrolled, &export_rollup/2) |> Map.new()

    days ++
      for {folder, names, chosen} <- hours,
          rollup <- chosen ++ for(name <- unrolled(names, chosen), rollup = exports[name], do: rollup),
          do: {folder, rollup}
  end

  # The rollups of an hour a read takes (`Telemetry.Blobs.chosen/1`), of `rollups`, each with its name.
  defp chosen(rollups) do
    taken = MapSet.new(Blobs.chosen(for {name, rollup} <- rollups, do: {name, rollup["exports"]}), &elem(&1, 0))
    for {name, rollup} <- rollups, MapSet.member?(taken, name), do: rollup
  end

  # The exports of an hour, by their names, that none of its `rolled` rollups holds, which a read rolls up itself.
  defp unrolled(names, rolled), do: Blobs.unrolled(names, for(rollup <- rolled, do: {nil, rollup["exports"]}))

  # The blobs of an hour's `names` that hold each of its exports once, as its wholes say (`Telemetry.Blobs.exports/2`).
  defp exported(call, names) do
    wholes = call |> Cache.read(Enum.filter(names, &(Blobs.current?(&1) and Blobs.whole?(&1))), fn _name, data -> Rollup.decode(data) end)
    Blobs.exports(names, for({name, rollup} <- wholes, do: {name, rollup["exports"]}))
  end

  defp export_rollup(name, data) do
    folder = Path.dirname(name)
    Rollup.of(List.wrap(export(name, data)), folder) |> Map.put("exports", [name])
  end

  # Each hour's folder and the names kept in it, of the hours that started after `from`, and each day's, where it's
  # put together: the days are listed at once.
  defp listed_days(call, from) do
    now = System.os_time(:nanosecond)
    days = for at <- (from - @hour)..now//@day, uniq: true, do: day(at)
    days = Enum.uniq(days ++ [day(now)])

    days
    |> Task.async_stream(&Artifact.list(call.own, "otlp/#{&1}/"), max_concurrency: 16, timeout: :infinity)
    |> Enum.flat_map(fn {:ok, names} -> names end)
    |> Enum.group_by(&Path.dirname/1)
  end

  defp listed(call, folder), do: Artifact.list(call.own, folder <> "/")

  @doc """
  Every export kept in the hours that started after `from`, in nanoseconds since 1970, that isn't among `read`, by its
  name, whenever it was kept: the names, and each export laid flat with its name, read from the hours they're in before
  those are put together (`prune/1`). One put together meanwhile is named, and not given. An export's hour is the one
  its name says, by the clock of the server that kept it, which may be behind, or long before it landed, as a buffer
  whose bucket was away keeps it: so it's never judged by that time.
  """
  def since(call, from, read) do
    to = System.os_time(:nanosecond)
    hours = Enum.uniq(for(at <- from..to//@hour, do: hour(at)) ++ [hour(to)])
    names = for hour <- hours, name <- Artifact.list(call.own, hour <> "/"), Blobs.export?(name), name not in read, do: name
    {names, decoded(call.own, names)}
  end

  @doc "Whether the export kept as `name` is in an hour that started after `from`, in nanoseconds since 1970, as `since/3` reads them."
  def since?(name, from), do: Path.dirname(name) >= hour(from)

  @doc """
  Rolls the exports `read`, each laid flat with its name, into a piece of each hour they're of, which holds only
  them. One made and never read again, as it only holds what's new: `prune/1` puts an hour's together once it's over.
  """
  def piece(_own, []), do: :ok

  def piece(own, read) do
    for {hour, read} <- Enum.group_by(read, fn {name, _batch} -> Path.dirname(name) end) do
      rollup = Rollup.of(Enum.map(read, &elem(&1, 1)), hour) |> Map.put("exports", Enum.map(read, &elem(&1, 0)))
      write(own, "#{hour}/piece-#{System.os_time(:nanosecond)}", Rollup.encode(rollup), ".rollup")
    end

    :ok
  end

  @doc "The exports kept as `names`, each by its name, as they're kept: OTLP's protobuf."
  def raw(call, names), do: for({name, {:ok, data, _tag}} <- Enum.zip(names, Artifact.read_all(call.own, names)), do: {name, data})

  @doc "The signal an export kept as `name` is of, `traces`, `metrics` or `logs`, or `nil` for one kept before OTLP."
  def signal("otlp/" <> _ = name), do: String.trim_leading(Blobs.extension(name), ".")
  def signal(_name), do: nil

  @doc "How much is kept: since when, in milliseconds since 1970, how many bytes, for how many days, and the most."
  def retention(own) do
    names = Artifact.list(own, "otlp/")

    %{
      since: names |> Enum.map(&since/1) |> Enum.min(fn -> nil end),
      bytes: Enum.sum_by(names, &bytes/1),
      days: @days,
      most_bytes: @most_bytes
    }
  end

  @doc """
  Folds each hour's exports once it's over and Alerts has read them, puts the hours of a day that's older than a couple
  of days into one rollup, and lets go of hours older than `days/0`, and then of the oldest while more than
  `most_bytes/0` is kept. Gives what it did.
  """
  def prune(call) do
    own = call.own
    now = System.os_time(:nanosecond)
    oldest = hour(now - @days * @day)
    names = Artifact.list(own, "otlp/") ++ Artifact.list(own, "batches/")
    kept = Enum.group_by(names, &folder/1)

    # An hour's exports are folded 10 minutes after it ends, those Alerts has read one by one (`since/3`), and the rest
    # once Alerts reads that hour no more, as one kept long after its hour.
    # A day that's put together has nothing more to fold.
    days = MapSet.new(for {day, _names} <- kept, String.ends_with?(day, "/24"), do: String.replace_suffix(day, "/24", ""))
    late = hour(now - Alerts.look() * 1_000_000)

    folded =
      for {hour, names} <- kept,
          hour_folder?(hour),
          hour >= oldest,
          hour < hour(now - 600_000_000_000),
          not MapSet.member?(days, Path.dirname(hour)),
          do: fold(call, hour, names, hour < late, now)

    compacted = for {day, names} <- Enum.group_by(Enum.flat_map(kept, fn {_f, names} -> names end), &day_of/1), compact(call, day, names, now), do: day

    names = Artifact.list(own, "otlp/") ++ Artifact.list(own, "batches/")
    {old, retained} = Enum.split_with(Enum.sort(Enum.group_by(names, &folder/1)), fn {hour, _names} -> hour < oldest end)
    {over, _retained} = past_most(Enum.reverse(retained), 0)
    let_go = old ++ over
    let_go_names = for {_hour, names} <- let_go, name <- names, do: name

    # What it let go and why, to find out where what's kept goes: those that are older than `days/0`, and those past `most_bytes/0`.
    Tracer.set_attributes(%{
      "one.hours.old" => length(old),
      "one.hours.over" => length(over),
      "one.bytes.let_go" => Enum.sum_by(let_go_names, &bytes/1),
      "one.bytes.kept" => Enum.sum_by(retained, fn {_hour, names} -> Enum.sum_by(names, &bytes/1) end)
    })

    remove(own, let_go_names)
    %{folded: Enum.sum(folded), compacted: length(compacted), let_go: length(let_go)}
  end

  # Folds an hour's exports, those Alerts read, or all of them where it's `late`: claims them for a new fold, `now`,
  # with any fold that stopped partway (`Telemetry.Alerts.claim/4`), writes each and lets go of its exports, then lets go
  # of what no read takes any more. How many exports it folded.
  defp fold(call, hour, names, late, now) do
    exports = Enum.filter(names, &Blobs.export?/1)
    folds = if exports == [], do: %{}, else: Alerts.claim(call, exports, now, late)
    pieces = Enum.filter(names, &(Blobs.current?(&1) and not Blobs.whole?(&1)))
    rollups = Map.new(Cache.read(call, pieces, fn _name, data -> Rollup.decode(data) end))
    for {fold, exports} <- folds, do: fold(call, hour, names, rollups, fold, exports)

    if folds != %{} or pieces != [] do
      names = listed(call, hour)
      read = Cache.read(call, Enum.filter(names, &Blobs.current?/1), fn _name, data -> Rollup.decode(data) end)
      remove(call.own, Blobs.spare(names, for({name, rollup} <- read, do: {name, rollup["exports"]})))
    end

    Enum.sum_by(folds, fn {_fold, exports} -> length(exports) end)
  end

  # A fold of an hour's `exports`: its whole rollup, its pieces that hold only its exports put together with the
  # rest rolled up, and a blob of each signal's exports, written unless they're there, and then its exports let go.
  # Where one of them can't be read, another server did the fold meanwhile, and let them go.
  defp fold(call, hour, names, rollups, fold, exports) do
    exports = Enum.sort(exports)

    with false <- Blobs.folded?(names, fold, exports),
         read = Artifact.read_all(call.own, exports),
         true <- Enum.all?(read, &match?({:ok, _data, _tag}, &1)) do
      data = Enum.zip(exports, for({:ok, data, _tag} <- read, do: data))
      held = MapSet.new(exports)
      pieces = for {_name, rollup} <- rollups, rollup["exports"] != [], Enum.all?(rollup["exports"], &MapSet.member?(held, &1)), do: rollup
      rolled = MapSet.new(Enum.flat_map(pieces, & &1["exports"]))
      fresh = for {name, data} <- data, not MapSet.member?(rolled, name), batch = export(name, data), do: batch
      whole = Map.put(Rollup.merge(pieces ++ [Rollup.of(fresh, hour)], 60_000_000_000), "exports", exports)
      write(call.own, "#{hour}/whole-#{fold}", Rollup.encode(whole), ".rollup")

      for {extension, data} <- Enum.group_by(data, &Blobs.extension(elem(&1, 0)), &elem(&1, 1)),
          do: write(call.own, "#{hour}/hour-#{fold}", :zlib.gzip(data), extension <> ".gz")
    end

    remove(call.own, exports)
    Alerts.folded(call, exports)
  end

  # A day's hours, once the day is older than a couple of days, put into one rollup, an hour a data point. Whether it was.
  defp compact(call, day, names, now) do
    day_folder = "otlp/#{day}"

    if day_folder < "otlp/#{day(now - @fine_days * @day)}" do
      {wholes, hours} = Enum.split_with(Enum.filter(names, &Blobs.rollup?/1), &day?(Path.dirname(&1)))
      {legacy, hours} = Enum.split_with(hours, &Blobs.hour?/1)
      if hours == [], do: false, else: roll_day(call, day_folder, wholes, hours, legacy)
    else
      false
    end
  end

  # The day's latest whole, and the rollups of its hours it doesn't hold yet that a read takes, put together, naming the
  # hours' rollups it holds: one left over by a compaction that stopped partway is let go, not put in again.
  defp roll_day(call, day_folder, wholes, hours, legacy) do
    read = Cache.read(call, Enum.filter([latest(wholes) | hours], & &1), fn _name, data -> Rollup.decode(data) end)
    {day, hours_read} = Enum.split_with(read, &day?(Path.dirname(elem(&1, 0))))
    held = MapSet.new(for {_name, whole} <- day, name <- whole["exports"], do: name)
    added = Enum.reject(hours_read, &MapSet.member?(held, elem(&1, 0)))

    if added != [] do
      taken = for {_folder, read} <- Enum.group_by(added, &Path.dirname(elem(&1, 0))), rollup <- chosen(read), do: rollup
      exports = MapSet.to_list(held) ++ Enum.map(added, &elem(&1, 0))
      whole = Map.put(Rollup.merge(Enum.map(day, &elem(&1, 1)) ++ taken, 3_600_000_000_000), "exports", exports)
      write(call.own, "#{day_folder}/whole-#{System.os_time(:nanosecond)}", Rollup.encode(whole), ".rollup")
    end

    # The day's new whole holds what the one before did: every whole before it goes, or, with nothing added, all but the
    # latest.
    kept = if added == [], do: latest(wholes)
    remove(call.own, (wholes -- [kept]) ++ hours ++ legacy)
    true
  end

  # Writes a blob, its size in its name. One that's there already was written by another look at the same hour that
  # ran at the same time, as this one, from the same exports: it's the same.
  defp write(own, name, data, extension) do
    if Artifact.write(own, "#{name}-#{byte_size(data)}#{extension}", data) in [:ok, :exists], do: :ok
  end

  # Removes blobs, as many at once as the bucket takes: an hour of exports is hundreds of them.
  defp remove(own, names),
    do: names |> Task.async_stream(&Artifact.remove(own, &1), max_concurrency: 16, timeout: :infinity) |> Stream.run()

  # The newest hours that fit in `most_bytes/0`, and the rest.
  defp past_most([], _bytes), do: {[], []}

  defp past_most([{_hour, names} = latest | older], bytes) do
    bytes = bytes + Enum.sum_by(names, &bytes/1)

    if bytes > @most_bytes do
      {[latest | older], []}
    else
      {over, retained} = past_most(older, bytes)
      {over, [latest | retained]}
    end
  end

  # Each of the exports `names` laid flat, with its name. One that isn't OTLP, as a device may send anything, is passed
  # over.
  defp decoded(own, names),
    do: for({name, {:ok, data, _tag}} <- Enum.zip(names, Artifact.read_all(own, names)), batch = export(name, data), do: {name, batch})

  @doc "The export kept as `name`, laid flat, or `nil` where it isn't OTLP. Of the trace `id` only, where it's given."
  def export(name, data, id \\ nil) do
    Otlp.decode(signal(name), if(gzipped?(name), do: :zlib.gunzip(data), else: data), id)
  rescue
    ErlangError ->
      Logger.warning("Telemetry couldn't read #{name}, #{byte_size(data)} bytes starting #{inspect(binary_part(data, 0, min(8, byte_size(data))))}: it isn't OTLP")
      nil
  end

  # The latest of the rollups kept as `names`, or `nil`: a day's whole.
  defp latest(names), do: names |> Enum.filter(&Blobs.current?/1) |> Enum.max_by(&Blobs.at/1, fn -> nil end)

  defp gzipped?(name), do: Path.extname(name) == ".gz"
  defp bytes(name), do: name |> String.replace_suffix(".gz", "") |> Path.rootname() |> String.split("-") |> List.last() |> String.to_integer()

  # The folder of the hour a blob is of, or of its day's: `otlp/2026-11-15/07`, `otlp/2026-11-15`. What was kept before
  # it was OTLP is of the same hour.
  defp folder(name) do
    folder = name |> Path.dirname() |> String.replace_prefix("batches/", "otlp/")
    if day?(folder), do: folder <> "/24", else: folder
  end

  # Whether a folder is a day's, `otlp/2026-11-15`, and not an hour's.
  defp day?(folder), do: length(String.split(folder, "/")) == 2
  defp hour_folder?(folder), do: length(String.split(folder, "/")) == 3 and not String.ends_with?(folder, "/24")
  defp day_of(name), do: name |> String.split("/") |> Enum.at(1)

  # When the oldest kept is from, in milliseconds since 1970: the start of its hour.
  defp since(name) do
    [_, day, hour | _] = String.split(name, "/")
    {:ok, at, 0} = DateTime.from_iso8601("#{day}T#{if String.contains?(hour, "-"), do: "00", else: hour}:00:00Z")
    DateTime.to_unix(at, :millisecond)
  end

  # The folder of the hour a time in nanoseconds since 1970 is in: `otlp/2026-11-15/07`.
  defp hour(at) do
    time = DateTime.from_unix!(div(at, 1_000_000_000))
    "otlp/#{Date.to_iso8601(time)}/#{String.pad_leading(to_string(time.hour), 2, "0")}"
  end

  defp day(at), do: at |> div(1_000_000_000) |> DateTime.from_unix!() |> Date.to_iso8601()
end
