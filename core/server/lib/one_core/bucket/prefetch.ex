defmodule OneCore.Bucket.Prefetch do
  @moduledoc """
  What this server's start reads of the bucket, asked before it asks, as Windows' Prefetcher reads what a program's
  start read last time: the program keeping the server running (`one serve run`) asks the presigner again each read
  and list this server's last start asked (`OneCore.Bucket.S3`), kept in its home as `prefetch`, as it starts it, and
  tells it each answer on its input as it comes (`Told::Prefetching`, then `Told::Prefetched`, in
  `core/client/src/serve.rs`), while its runtime boots.

  An answer is given to each ask that's the same, as a start reads some blobs twice (whether it's on its owner's list,
  then whose apps it runs), and only until the start is over (`done/0`). An ask whose answer is on its way waits for
  it; any other is the asker's to send. It's told only on this run's own
  input, so what it holds is what the bucket said after this server was started, and nothing is kept for the next but
  which asks to make. A blob this server writes, replaces or removes as it starts has what was read of it, by a read or
  a list, dropped, so nothing asked after its own write is answered from before it.

  Its state is plain (`new/1`, `asked/3`, `told/3`, `wrote/2`, `done/1`), as `core/server/checks/prefetch.exs` runs
  it; the process here keeps it, and the program's input is read by a process of its own (`await_input/0`).
  """
  use GenServer
  alias OneCore.{Iroh, Server}

  defstruct promised: MapSet.new(), answers: %{}, waiting: %{}, asked: [], over: false

  ## The state

  @doc "Nothing told yet, `promised` the asks that will be."
  def new(promised \\ []), do: %__MODULE__{promised: MapSet.new(promised)}

  @doc """
  An ask made by `from`: `{:answer, response, state}`, an answer that was told, `{:wait, state}`, one that's on its way
  (`told/3` gives it to `from`), or `{:ask, state}`, none, for the asker to send.
  """
  def asked(%__MODULE__{over: true} = state, _ask, _from), do: {:ask, state}

  def asked(state, ask, from) do
    state = %{state | asked: if(ask in state.asked, do: state.asked, else: [ask | state.asked])}

    case state.answers do
      %{^ask => response} ->
        {:answer, response, state}

      _ ->
        if ask in state.promised,
          do: {:wait, %{state | waiting: Map.update(state.waiting, ask, [from], &[from | &1])}},
          else: {:ask, state}
    end
  end

  @doc """
  What was told of `ask`, `response`, or `nil` where the program couldn't: `{replies, state}`, each `{from, reply}`
  for whoever waits on it. Kept for the next to ask only while it's still promised, as a write drops what it changes.
  """
  def told(state, ask, response) do
    {waiting, state} = pop_in(state.waiting[ask])
    waiting = waiting || []
    reply = if response, do: {:answer, response}, else: :ask
    promised = ask in state.promised
    state = %{state | promised: MapSet.delete(state.promised, ask)}

    state =
      if promised and response != nil and !state.over,
        do: %{state | answers: Map.put(state.answers, ask, response)},
        else: state

    {for(from <- waiting, do: {from, reply}), state}
  end

  @doc "This server writes, replaces or removes the blob at `key`: whatever read it is dropped."
  def wrote(state, key) do
    reads = &reads?(&1, key)

    %{
      state
      | answers: Map.reject(state.answers, fn {ask, _} -> reads.(ask) end),
        promised: MapSet.reject(state.promised, reads)
    }
  end

  @doc "The start is over: `{asked, replies, state}`, the asks it made, in order, and `:ask` for whoever still waits."
  def done(state) do
    replies = for {_ask, waiting} <- state.waiting, from <- waiting, do: {from, :ask}

    {Enum.reverse(state.asked), replies, %{state | over: true, answers: %{}, waiting: %{}, promised: MapSet.new()}}
  end

  # Whether `ask`, as the presigner reads it, reads the blob at `key`: a read of it, or a list of a prefix of it.
  defp reads?(ask, key) do
    case JSON.decode(ask) do
      {:ok, %{"read" => ^key}} -> true
      {:ok, %{"list" => prefix}} when is_binary(prefix) -> String.starts_with?(key, prefix)
      _ -> false
    end
  end

  ## The process

  @doc """
  Starts keeping what's told, as the server starts, before anything it starts asks the bucket. Where it was started
  with `ONE_PREFETCH`, it reads what it's told from its input meanwhile, in a process of its own.
  """
  def start do
    # The program says what it asks as it starts the server, before it asks it, so this is read at once.
    promised =
      with "1" <- System.get_env("ONE_PREFETCH"),
           {:ok, %{"prefetching" => asks}} <- line(),
           do: asks,
           else: (_ -> [])

    {:ok, _} = GenServer.start(__MODULE__, promised, name: __MODULE__)

    if promised != [],
      do: :persistent_term.put({__MODULE__, :reader}, spawn(fn -> read(promised) end))

    :ok
  end

  @doc "Returns once whatever it's told on its input has been read, so what reads the input after has the rest."
  def await_input do
    with reader when is_pid(reader) <- :persistent_term.get({__MODULE__, :reader}, nil) do
      ref = Process.monitor(reader)
      receive do: ({:DOWN, ^ref, _, _, _} -> :ok)
    end

    :ok
  end

  @doc "The response the presigner gave `ask` as the server started, or `:ask` where it's the asker's to send."
  def take(ask) do
    GenServer.call(__MODULE__, {:asked, ask}, :infinity)
  catch
    :exit, _not_starting -> :ask
  end

  @doc "Says this server writes, replaces or removes the blob at `key`."
  def wrote(key) do
    GenServer.call(__MODULE__, {:wrote, key})
  catch
    :exit, _not_starting -> :ok
  end

  @doc "Says the start is over: what it asked is kept in its home, for its next start to have asked as it boots."
  def done do
    GenServer.call(__MODULE__, :done)
  catch
    :exit, _not_starting -> :ok
  end

  # Each ask is told once, or the input closed.
  defp read(asks) do
    Enum.reduce_while(asks, :ok, fn _ask, :ok ->
      case line() do
        {:ok, %{"prefetched" => %{"ask" => ask, "response" => response}}} ->
          GenServer.cast(__MODULE__, {:told, ask, response && response(response)})
          {:cont, :ok}

        _closed ->
          {:halt, :closed}
      end
    end)

    GenServer.cast(__MODULE__, :closed)
  end

  defp line do
    with line when is_binary(line) <- IO.read(:line),
         {:ok, json} <- Iroh.told(line),
         do: {:ok, JSON.decode!(json)},
         else: (_ -> :closed)
  end

  defp response(%{"status" => status, "headers" => headers, "body" => body}),
    do: Req.Response.new(status: status, headers: Enum.to_list(headers), body: Base.decode64!(body))

  @impl true
  def init(promised), do: {:ok, new(promised)}

  @impl true
  def handle_call({:asked, ask}, from, state) do
    case asked(state, ask, from) do
      {:answer, response, state} -> {:reply, {:ok, response}, state}
      {:wait, state} -> {:noreply, state}
      {:ask, state} -> {:reply, :ask, state}
    end
  end

  def handle_call({:wrote, key}, _from, state), do: {:reply, :ok, wrote(state, key)}

  def handle_call(:done, _from, state) do
    {asked, replies, state} = done(state)
    reply(replies)
    file = Path.join(Server.home(), "prefetch")
    writing = "#{file}.#{System.unique_integer([:positive])}"
    File.write!(writing, JSON.encode!(asked))
    File.rename!(writing, file)
    {:reply, :ok, state}
  end

  @impl true
  def handle_cast({:told, ask, response}, state) do
    {replies, state} = told(state, ask, response)
    reply(replies)
    {:noreply, state}
  end

  # The input closed before all was told: nothing more will be.
  def handle_cast(:closed, state) do
    {replies, state} =
      Enum.reduce(state.promised, {[], state}, fn ask, {replies, state} ->
        {more, state} = told(state, ask, nil)
        {more ++ replies, state}
      end)

    reply(replies)
    {:noreply, state}
  end

  defp reply(replies) do
    for {from, reply} <- replies,
        do: GenServer.reply(from, if(reply == :ask, do: :ask, else: {:ok, elem(reply, 1)}))
  end
end
