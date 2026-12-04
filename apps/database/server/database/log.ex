defmodule Database.Log do
  @moduledoc """
  A database's blobs: its log and its snapshots.

  `log/<number>` holds the pages of the database file that one write changed, and the server that wrote it. The
  numbers have no gaps, and each blob is written only if absent, so no two servers write the same number. Writing
  the next number is the lease: the server named in the newest blob holds it, and a server takes it by writing a
  blob with no pages.

  `snapshot/<number>` is the whole database file as it was after that log blob, which any SQLite opens. The newest
  two are kept and the ones before them removed, since the log after a snapshot is all that's read with it. So the
  entries before the older snapshot are never read again by a server opening the database, and they're removed
  (`compact/2`), as one a transaction is the most of a bucket's blobs (4 Dec: 83,519 of Virtual Office's, PTC).

  A removed number would let a server that's behind write it again, as one that held the lease before it was cut off
  for long, or one that read the log just before it moved on: the write lands where no one reads. So `log/floor`
  says the number below which entries may be gone, and it's raised before any is removed and never lowered. A write
  is in the log only where its number isn't below the floor read after it (`Rules.gone?/2`), and a read that finds
  the log's end is the end only where the floor read after it isn't past it; otherwise the server is behind the
  log, as if another had written that number, and reads it again from the newest snapshot.

  Nothing here needs more of the bucket than writing a blob only if it's absent, or only if it's still the one
  read, and a read seeing every write that landed before it.

  Putting a database back to an earlier moment is the database app's to offer, from its log. It isn't built early.
  """
  alias OneCore.Artifact
  alias Database.Lease.Rules
  import Kernel, except: [floor: 1]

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
  The log's entries after `number`, in order, or `:gone` where those after it were removed (`compact/2`). Most often there's none, as where a server asks whether the one holding
  the lease wrote anything before it went, so the next is read alone first, and the rest `@together` at a time.
  """
  def since(artifact, number) do
    entries =
      case entry(artifact, number + 1) do
        nil -> []
        next -> [next | together(artifact, number + 1)]
      end

    if Rules.gone?(number + length(entries) + 1, floor(artifact)), do: :gone, else: entries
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

  @doc """
  The log's entry after `number`, `nil` where there's none yet, or `:gone` where it was removed (`compact/2`), as
  another server wrote it and the log moved on.
  """
  def next(artifact, number) do
    with nil <- entry(artifact, number + 1), do: if(Rules.gone?(number + 1, floor(artifact)), do: :gone)
  end

  @doc """
  Writes the log's entry `number`, unless a server already has: `:ok`, `:exists`, or `:gone` where it was written
  and removed, so what's written now is below the floor and nobody reads it.
  """
  def write(artifact, number, entry) do
    with :ok <- Artifact.write(artifact, name("log", number), :erlang.term_to_binary(entry, [:compressed])) do
      if Rules.gone?(number, floor(artifact)), do: :gone, else: :ok
    end
  end

  @doc "The number below which the log's entries may have been removed (`compact/2`), 0 where none has been."
  def floor(artifact) do
    case Artifact.read(artifact, "log/floor") do
      {:ok, floor, _tag} -> String.to_integer(floor)
      :absent -> 0
    end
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
        compact(artifact, older |> Path.basename() |> String.to_integer())

      _only ->
        :ok
    end

    :ok
  end

  # How many entries are removed at once, each a trip to the bucket.
  @removed_together 16

  # Removes the log's entries before `older`, the older of the two snapshots kept, once the floor says they may be
  # gone. Each is removed only once the floor's past it, so a server stopped partway leaves the rest to the next
  # snapshot's, and one that lists an entry written after the floor was raised, below it, by a server that was behind,
  # removes that too.
  defp compact(artifact, older) do
    floor = Artifact.update(artifact, "log/floor", &Integer.to_string(max(older, if(&1, do: String.to_integer(&1), else: 0))))
    floor = String.to_integer(floor)

    artifact
    |> Artifact.list("log/")
    |> Enum.filter(&match?({number, ""} when number < floor, Integer.parse(Path.basename(&1))))
    |> Task.async_stream(&Artifact.remove(artifact, &1), max_concurrency: @removed_together, timeout: :infinity)
    |> Stream.run()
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
