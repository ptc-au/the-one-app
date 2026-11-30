defmodule Telemetry.Held do
  @moduledoc """
  What a server's buffer holds (`Telemetry.Buffer`), as step functions: handed what happened, they give what's held
  next, and the buffer does what that says. It's each signal's exports not yet in a batch, newest first, and the batches
  being kept, each by the name of the blob it's kept as (`Telemetry.Store`).

  A batch's name is chosen once, as it's made, and it's kept under that name however many times it's tried: the
  bucket writes a blob only where there's none, so a write that landed though the server never heard is found there,
  not kept again under another name. The buffer writes a batch to its file before it tries the bucket, so a server that
  stops in between tries the same name when it starts again.
  """
  @moduledoc pure: true

  @doc "Nothing held."
  def new, do: %{exports: %{}, batches: %{}}

  @doc "Holds `otlp`, an export request of `signal`."
  def add(held, signal, otlp), do: %{held | exports: Map.update(held.exports, signal, [otlp], &[otlp | &1])}

  @doc """
  Puts each signal's exports into a batch of its own, named by `source`, the server holding them, and `now`, in
  nanoseconds since 1970: OTLP's export requests put one after the other are one request holding all of theirs.
  """
  def batched(held, source, now) do
    made = for {signal, exports} <- held.exports, data = IO.iodata_to_binary(Enum.reverse(exports)), into: %{}, do: {name(now, source, signal, data), {signal, data}}
    %{held | exports: %{}, batches: Map.merge(held.batches, made)}
  end

  @doc "Lets go of the batch `name`, which the bucket has, whether it was written now or before."
  def kept(held, name), do: %{held | batches: Map.delete(held.batches, name)}

  @doc "How many bytes are held."
  def bytes(held), do: Enum.sum_by(held.batches, fn {_name, {_signal, data}} -> byte_size(data) end) + Enum.sum_by(held.exports, fn {_signal, exports} -> Enum.sum_by(exports, &byte_size/1) end)

  @doc """
  Lets go of the oldest while more than `most` bytes are held: batches, oldest first, then the oldest export of the
  signal holding most. Gives what's held and what it let go, each `{signal, bytes}`.
  """
  def at_most(held, most), do: over(held, bytes(held), most, [])

  defp over(held, bytes, most, gone) when bytes <= most, do: {held, Enum.reverse(gone)}

  defp over(%{batches: batches} = held, bytes, most, gone) when batches != %{} do
    {name, {signal, data}} = Enum.min_by(batches, fn {name, _batch} -> to(name) end)
    over(kept(held, name), bytes - byte_size(data), most, [{signal, byte_size(data)} | gone])
  end

  defp over(held, bytes, most, gone) do
    {signal, exports} = Enum.max_by(held.exports, fn {_signal, exports} -> Enum.sum_by(exports, &byte_size/1) end)
    {exports, [oldest]} = Enum.split(exports, -1)
    exports = if exports == [], do: Map.delete(held.exports, signal), else: Map.put(held.exports, signal, exports)
    over(%{held | exports: exports}, bytes - byte_size(oldest), most, [{signal, byte_size(oldest)} | gone])
  end

  @doc """
  What's held as the buffer's file has it: frames of a name and bytes, each after its size, a byte for the name and 4
  for the bytes. A batch's name is its blob's; an export not in a batch yet is named by its signal.
  """
  def frames(held) do
    batches = for {name, {_signal, data}} <- Enum.sort(held.batches), do: frame(name, data)
    exports = for {signal, exports} <- held.exports, otlp <- Enum.reverse(exports), do: frame(signal, otlp)
    [batches, exports]
  end

  @doc "An export of `signal` as a frame of the buffer's file, to add to its end."
  def frame(name, data), do: [<<byte_size(name)::8>>, name, <<byte_size(data)::32>>, data]

  @doc "What a buffer's file holds. A frame cut short, as one written as the server crashed, is the file's end."
  def read(data, signals), do: read(data, signals, new())

  defp read(<<size::8, name::binary-size(size), bytes::32, data::binary-size(bytes), rest::binary>>, signals, held) do
    held = if name in signals, do: add(held, name, data), else: %{held | batches: Map.put(held.batches, name, {signal(name), data})}
    read(rest, signals, held)
  end

  defp read(_rest, _signals, held), do: held

  @doc "The name of a blob that's a batch of `signal`'s exports, kept by `source` at `to`, in nanoseconds since 1970."
  def name(to, source, signal, data) do
    at = DateTime.from_unix!(div(to, 1_000_000_000))
    "otlp/#{Date.to_iso8601(at)}/#{String.pad_leading(to_string(at.hour), 2, "0")}/#{to}-#{source}-#{byte_size(data)}.#{signal}"
  end

  defp signal(name), do: name |> Path.extname() |> String.trim_leading(".")
  defp to(name), do: name |> Path.basename() |> String.split("-") |> hd() |> String.to_integer()
end
