defmodule Database.Log do
  @moduledoc """
  A database's blobs: its log and its snapshots.

  `log/<number>` holds the pages of the database file that one write changed, and the server that wrote it. The
  numbers have no gaps, and each blob is written only if absent, so no two servers write the same number. Writing
  the next number is the lease: the server named in the newest blob holds it, and a server takes it by writing a
  blob with no pages.

  `snapshot/<number>` is the whole database file as it was after that log blob, which any SQLite opens. The newest
  two are kept and the ones before them removed, since the log after a snapshot is all that's read with it. So the
  entries before the older snapshot are never read again by a server opening the database, and once that has been so
  for two days each is replaced by one that holds nothing (`erase/2`), as 2.8 GB of Backups' own database's 38,581
  entries were. No number is ever given up, which is what makes writing
  the next one the lease: a server that was cut off for long, and writes the number after the last it read, finds it
  taken, as it would have, and not that its write landed where no one reads.

  Nothing here needs more of the bucket than writing a blob only if it's absent.

  Putting a database back to an earlier moment is the database app's to offer, from its log. It isn't built early.
  """
  alias OneCore.Artifact

  @doc "The newest snapshot's number, or 0 with none."
  def snapshot(artifact) do
    case List.last(Artifact.list(artifact, "snapshot/")) do
      nil -> 0
      name -> String.to_integer(Path.basename(name))
    end
  end

  # How many of the log's entries are read at once. A large database has dozens between two snapshots, and each
  # read is a trip across the internet.
  @together 32

  @doc """
  The log's entries after `number`, in order. Most often there's none, as where a server asks whether the one holding
  the lease wrote anything before it went, so the next is read alone first, and the rest `@together` at a time.
  """
  def since(artifact, number) do
    case entry(artifact, number + 1) do
      nil -> []
      next -> [next | together(artifact, number + 1)]
    end
  end

  defp together(artifact, number) do
    read = Artifact.read_all(artifact, for(at <- 1..@together, do: name("log", number + at)))

    entries =
      for {:ok, entry, _tag} <- Enum.take_while(read, &(&1 != :absent)), do: :erlang.binary_to_term(entry, [:safe])

    if length(entries) == @together, do: entries ++ together(artifact, number + @together), else: entries
  end

  @doc "A log entry: its `server`, and for a write its `pages` by their numbers and the file's `size` in pages."
  def entry(artifact, number) do
    with {:ok, entry, _tag} <- Artifact.read(artifact, name("log", number)) do
      :erlang.binary_to_term(entry, [:safe])
    else
      :absent -> nil
    end
  end

  @doc "Writes the log's entry `number`, unless a server already has."
  def write(artifact, number, entry) do
    Artifact.write(artifact, name("log", number), :erlang.term_to_binary(entry, [:compressed]))
  end

  @doc """
  Keeps the file at `copy`, the database file as it was, as the snapshot after the log's entry `number`, and removes
  the snapshots before the one it follows. That one stays for a server that is about to read it. It's sent from the
  file a part at a time, so however large the database, a server holds little of it.
  """
  def keep(artifact, number, copy) do
    Artifact.upload_file(artifact, name("snapshot", number), copy)

    case Enum.reverse(Artifact.list(artifact, "snapshot/")) do
      [_newest, older | gone] ->
        for old <- gone, do: Artifact.remove(artifact, old)
        erase(artifact, older |> Path.basename() |> String.to_integer())


      _only ->
        :ok
    end

    :ok
  end

  # How many entries at once are replaced, each a trip to the bucket.
  @erased_together 16

  # How long, in milliseconds, after the snapshot before them was the older of the two kept that entries are replaced:
  # a backup of the bucket (`Backups`) reads a database's snapshot, and the entries after it later, so it holds those
  # only while the snapshot it read is still one of the newest two, or a time longer than a backup takes has passed. This
  # is paced by the clock of the server that keeps the snapshot, as a clock only paces a wait (`monotonic-clock` in
  # `checks/assumptions.exs`).
  @erased_after 2 * 86_400_000

  # Replaces the entries before `older`, the older of the two snapshots kept, with ones that hold nothing, once it has
  # been that for `@erased_after`. The blob `log/erased` says which of the entries are, and which snapshot was the older one
  # since when.
  defp erase(artifact, older) do
    {marker, tag} =
      case Artifact.read(artifact, "log/erased") do
        {:ok, json, tag} -> {JSON.decode!(json), tag}
        :absent -> {%{"erased" => 0, "bound" => 0, "at" => 0}, nil}
      end

    now = System.os_time(:millisecond)
    erased = if marker["bound"] - 1 > marker["erased"] and now - marker["at"] >= @erased_after, do: erase(artifact, marker["erased"] + 1, marker["bound"] - 1), else: marker["erased"]
    {bound, at} = if older > marker["bound"], do: {older, now}, else: {marker["bound"], marker["at"]}
    kept = %{"erased" => erased, "bound" => bound, "at" => at}

    if kept != marker do
      json = JSON.encode!(kept)
      if tag, do: Artifact.replace(artifact, "log/erased", json, tag), else: Artifact.write(artifact, "log/erased", json)
    end
  end

  # Replaces the entries `first` to `last`, and gives `last`.
  defp erase(artifact, first, last) do
    nothing = :erlang.term_to_binary(%{server: nil}, [:compressed])

    first..last
    |> Task.async_stream(
      fn number ->
        # An entry is replaced where it's still the one that was listed, with the tag it was listed with.
        case OneCore.Bucket.list_tagged(artifact.prefix <> name("log", number)) do
          [{_key, tag}] -> Artifact.replace(artifact, name("log", number), nothing, tag)
          [] -> :absent
        end
      end,
      max_concurrency: @erased_together,
      timeout: :infinity
    )
    |> Stream.run()

    last
  end

  @doc """
  Makes `file` the database as it was after the snapshot `number` and then `entries`. `:gone` if that snapshot has
  been removed since it was listed, which means there are newer ones.
  """
  def restore(artifact, number, entries, file) do
    # The snapshot is read into the file a part at a time, as it's kept (`keep/3`).
    case if(number > 0, do: Artifact.download_file(artifact, name("snapshot", number), file), else: File.write!(file, "")) do
      :absent -> :gone
      _read -> apply_entries(entries, file)
    end
  end

  @doc "Writes the pages of `entries` into `file`, the database as it was before them."
  def apply_entries(entries, file) do
    {:ok, writing} = :file.open(file, [:read, :write, :raw, :binary])

    for %{pages: [{_number, first} | _] = pages, size: size} <- entries do
      :ok = :file.pwrite(writing, for({number, page} <- pages, do: {(number - 1) * byte_size(first), page}))
      {:ok, _} = :file.position(writing, size * byte_size(first))
      :ok = :file.truncate(writing)
    end

    :ok = :file.close(writing)
  end

  @doc """
  What the transaction just committed to the database `file` changed: the file's size in pages and the pages
  written, by their numbers. `nil` if it changed nothing.

  SQLite wrote them to its write-ahead log, which holds that one transaction, as its file format says
  (https://www.sqlite.org/fileformat2.html#the_write_ahead_log): a header of 32 bytes with the page size and two salts,
  then frames of a page's number, the file's size where the transaction ends, the header's salts, a checksum, and the
  page. A frame whose salts aren't the header's is left from before the log was last reset, which SQLite ignores too.
  """
  def changed(file) do
    case File.read(file <> "-wal") do
      {:ok, <<_::binary-8, page::32, _::binary-4, salt::binary-8, _::binary-8, frames::binary>>} -> frames(frames, page, salt, %{}, 0)
      {:ok, ""} -> nil
      {:error, :enoent} -> nil
    end
  end

  defp frames(<<number::32, size::32, salt::binary-8, _::binary-8, rest::binary>>, page, salt, pages, _size) do
    <<data::binary-size(^page), rest::binary>> = rest
    frames(rest, page, salt, Map.put(pages, number, data), size)
  end

  defp frames(_ended, _page, _salt, pages, size) when size > 0, do: {size, Enum.sort(pages)}

  defp name(kind, number), do: "#{kind}/" <> String.pad_leading("#{number}", 16, "0")
end
