defmodule Telemetry.Buffer do
  @moduledoc """
  What servers and clients export, held in memory on this server and kept every `@every` (`Telemetry.Store.keep/4`),
  as the OpenTelemetry Collector's batch processor holds what it's sent: so a hook that's told of an export answers
  at once, however slow the bucket is just then, and an hour's exports are a few blobs a minute rather than one for
  each.

  OTLP's export requests put one after the other are one request holding all of theirs, so what's held of a signal
  is kept as one blob, a batch, whose name is chosen once (`Telemetry.Held`). What couldn't be kept is held for the next
  time under the same name, so one that landed though the server never heard isn't kept twice, up to `@most` bytes, past
  which the oldest is let go, saying how much. What's held when the server stops is kept as it stops.

  What's held is on this server's disk too, as the Collector's file storage holds its queue: each export is added to
  the app's own file (`buffered.otlp` in `OneCore.Call`'s `folder`) as it arrives, and the file is written again as
  what's held changes, a batch before it's tried, so a crash or a reboot loses none of it, and it's kept after the
  server starts again, once (`Telemetry.Held.frames/1`).
  """
  use GenServer
  require Logger
  alias OneCore.Call
  alias Telemetry.{Held, Otlp, Store}

  @every 30_000
  @most 16 * 1024 * 1024

  @doc "Holds `otlp`, an export request of `signal`, to be kept in `call`'s own artifact with the next."
  def add(%Call{} = call, signal, otlp) when is_binary(otlp) do
    if signal not in Otlp.signals(), do: raise("There's no signal #{signal}: it's one of #{Enum.join(Otlp.signals(), ", ")}")
    buffer = Call.process(call, __MODULE__, call.own.prefix, {String.slice(call.server, 0, 8), Path.join(call.folder, "buffered.otlp")})
    GenServer.cast(buffer, {:add, call.own, signal, otlp})
  end

  # `held` is what's held (`Telemetry.Held`), as `file` has it, and `own` the artifact it's kept in, as the last call
  # had it: none until a call says, after the server starts.
  @impl true
  def init({source, file}) do
    Process.flag(:trap_exit, true)
    Process.send_after(self(), :keep, @every)
    File.mkdir_p!(Path.dirname(file))

    held =
      case File.read(file) do
        {:ok, data} -> Held.read(data, Otlp.signals())
        {:error, :enoent} -> Held.new()
      end

    {:ok, at_most(%{source: source, file: file, own: nil, held: held})}
  end

  @impl true
  def handle_cast({:add, own, signal, otlp}, buffer) do
    File.write!(buffer.file, Held.frame(signal, otlp), [:append])
    {:noreply, at_most(%{buffer | own: own, held: Held.add(buffer.held, signal, otlp)})}
  end

  @impl true
  def handle_info(:keep, buffer) do
    Process.send_after(self(), :keep, @every)
    {:noreply, kept(buffer)}
  end

  def handle_info(_message, buffer), do: {:noreply, buffer}

  # A buffer that ran on as its app was updated from a version that held each signal's exports in a list, with no
  # batches: they're its exports not in a batch yet.
  @impl true
  def code_change(_old, %{held: held} = buffer, _extra) when not is_map_key(held, :batches),
    do: {:ok, buffer |> Map.delete(:bytes) |> Map.put(:held, %{Held.new() | exports: held})}

  def code_change(_old, buffer, _extra), do: {:ok, buffer}

  @impl true
  def terminate(_why, buffer), do: kept(buffer)

  # Puts what's held into batches, writes them to the file, and then keeps each, holding on to those it couldn't.
  defp kept(%{own: nil} = buffer), do: buffer

  defp kept(buffer) do
    buffer = written(%{buffer | held: Held.batched(buffer.held, buffer.source, System.os_time(:nanosecond))})

    held =
      Enum.reduce(buffer.held.batches, buffer.held, fn {name, {signal, data}}, held ->
        try do
          Store.keep(buffer.own, name, data)
          Held.kept(held, name)
        rescue
          error ->
            Logger.warning("Telemetry couldn't keep #{byte_size(data)} bytes of #{signal}, and tries again in #{div(@every, 1000)} s: #{Exception.message(error)}")
            held
        end
      end)

    written(%{buffer | held: held})
  end

  # Lets go of the oldest while more than `@most` bytes are held, and writes what's held again if it did.
  defp at_most(buffer) do
    case Held.at_most(buffer.held, @most) do
      {_held, []} ->
        buffer

      {held, gone} ->
        for {signal, bytes} <- gone,
            do: Logger.warning("Telemetry let go of #{bytes} bytes of #{signal}: more than #{div(@most, 1024 * 1024)} MB was waiting to be kept")

        written(%{buffer | held: held})
    end
  end

  # Writes what's held to its file again, whole, or removes the file with nothing held.
  defp written(%{held: %{exports: exports, batches: batches}, file: file} = buffer) when exports == %{} and batches == %{} do
    File.rm(file)
    buffer
  end

  defp written(buffer) do
    File.write!(buffer.file <> ".part", Held.frames(buffer.held))
    File.rename!(buffer.file <> ".part", buffer.file)
    buffer
  end
end
