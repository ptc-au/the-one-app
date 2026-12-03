defmodule Backups.List do
  @moduledoc """
  A backup's list of blobs, read from the file it's in one blob at a time, so only one is held however many there
  are. It's JSON, `{"at": <when>, "blobs": [{"key": ..., "tag": ..., ...}, ...]}`, as `one restore` reads it, and a
  blob in it holds only strings and numbers, so where one ends is the `}` outside of a string.
  """
  @part 1_048_576

  @doc "Opens the list in the file at `path`."
  def open(path) do
    {:ok, file} = :file.open(path, [:read, :raw, :binary])
    {:ok, head} = :file.read(file, @part)
    {start, length} = :binary.match(head, ~s("blobs":[))
    {file, binary_part(head, start + length, byte_size(head) - start - length)}
  end

  @doc "The next blob, as JSON decoded, and the list after it, or `nil` at the end."
  def next({file, buffer}) do
    case blob(buffer) do
      {:ok, blob, rest} -> {JSON.decode!(blob), {file, rest}}
      :end -> nil
      :more -> more(file, buffer)
    end
  end

  defp more(file, buffer) do
    case :file.read(file, @part) do
      {:ok, data} -> next({file, buffer <> data})
      :eof -> raise "the list of blobs ends inside a blob"
    end
  end

  @doc "Closes the list."
  def close({file, _buffer}), do: :file.close(file)

  @doc "Every blob in the list in the file at `path`, one at a time."
  def stream(path) do
    Stream.resource(fn -> open(path) end, &next_blob/1, &close/1)
  end

  defp next_blob(list) do
    case next(list) do
      {blob, list} -> {[blob], list}
      nil -> {:halt, list}
    end
  end

  # The text of the first blob in `buffer`, and what follows it, `:end` where the list's array ends, or `:more` where
  # the buffer ends before either.
  defp blob(<<char, rest::binary>>) when char in [?\s, ?\n, ?\t, ?\r, ?,], do: blob(rest)
  defp blob(<<?], _::binary>>), do: :end
  defp blob(<<?{, _::binary>> = buffer), do: close_of(buffer, 1, false, 1)
  defp blob(""), do: :more

  # `at` is the byte after the `{`s and `}`s read so far, `string` whether it's inside a string, and `depth` how many
  # `{` are open.
  defp close_of(buffer, at, _string, _depth) when at >= byte_size(buffer), do: :more

  defp close_of(buffer, at, string, depth) do
    case {:binary.at(buffer, at), string} do
      {?\\, true} -> close_of(buffer, at + 2, true, depth)
      {?", _} -> close_of(buffer, at + 1, not string, depth)
      {?{, false} -> close_of(buffer, at + 1, false, depth + 1)
      {?}, false} when depth == 1 -> {:ok, binary_part(buffer, 0, at + 1), binary_part(buffer, at + 1, byte_size(buffer) - at - 1)}
      {?}, false} -> close_of(buffer, at + 1, false, depth - 1)
      _ -> close_of(buffer, at + 1, string, depth)
    end
  end
end
