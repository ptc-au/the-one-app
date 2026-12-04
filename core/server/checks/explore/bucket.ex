defmodule Explore.Bucket do
  @moduledoc """
  A bucket for the model checker, in memory, where each call is one step. It keeps the assumptions written in
  `OneCore.Bucket`'s callbacks and no more: a conditional write lands whole or not at all, and a read sees every write
  that landed before it (https://developers.cloudflare.com/r2/reference/consistency/). A write may be lost on the way,
  or its answer after it landed, or held up past the server's timeout and land later, or land twice (`Explore.ask/3`);
  the server hears each it isn't answered as `OneCore.Edge.Unreachable`.
  """
  @behaviour OneCore.Bucket

  # How many keys a page of a tagged listing has: two, so a listing is several steps, as a real bucket's is past a thousand.
  @page 2

  @doc "Empties it, and has `OneCore.Bucket` use it."
  def start do
    if :ets.whereis(__MODULE__) != :undefined, do: :ets.delete(__MODULE__)
    :ets.new(__MODULE__, [:named_table, :public])
    Application.put_env(:one_core, :bucket, {__MODULE__, nil})
  end

  @doc "Puts `data` at `key` with no step, as a world is set up."
  def put(key, data), do: :ets.insert(__MODULE__, {{:blob, key}, data, tag(data), nil})

  @doc """
  Every key that starts with `prefix`, in order, as `OneCore.Bucket.list/1` guarantees, listed with no step, for an
  invariant to look at. ETS gives them in an order that isn't the same from one VM to the next.
  """
  def list_all(prefix), do: Enum.sort(for([key] <- :ets.match(__MODULE__, {{:blob, :"$1"}, :_, :_, :_}), String.starts_with?(key, prefix), do: key))

  @doc "What's at `key`, read with no step, for an invariant to look at."
  def get(key) do
    case :ets.lookup(__MODULE__, {:blob, key}) do
      [{_, data, _tag, _id}] -> data
      [] -> nil
    end
  end

  # A blob's ETag is the MD5 of its bytes, as S3's and R2's are for a blob written whole (`etag-md5` in
  # `assumptions.exs`): the same bytes written again have the same one, so a write over it still lands.
  defp tag(data), do: Base.encode16(:crypto.hash(:md5, data), case: :lower)

  defp step(label, key), do: Explore.step(called(label, key), {touches(label), key})

  defp called(label, key), do: "#{label} #{key |> String.split("/") |> Enum.take(-3) |> Enum.join("/") |> String.replace(~r/([0-9a-f]{8})[0-9a-f]{56}/, "\\1…")}"
  defp touches(label), do: %{"read" => :read, "list" => :list}[label] || :write

  # A change sent across the internet, which may be lost, held up or sent twice on the way.
  defp sent(label, key, made) do
    case Explore.ask(called(label, key), {touches(label), key}, made) do
      {:ok, answer} -> answer
      :timeout -> raise(OneCore.Edge.Unreachable, "the bucket didn't answer in time")
    end
  end

  @impl true
  def read(_, key) do
    step("read", key)

    case :ets.lookup(__MODULE__, {:blob, key}) do
      [{_, data, tag, _id}] -> {:ok, data, tag}
      [] -> :absent
    end
  end

  @impl true
  def download_file(where, key, path) do
    with {:ok, data, tag} <- read(where, key) do
      File.write!(path, data)
      {:ok, tag}
    end
  end

  @impl true
  def read_all(where, keys), do: Enum.map(keys, &read(where, &1))

  @impl true
  def write(_, key, data, id) do
    sent("write", key, fn -> if :ets.insert_new(__MODULE__, {{:blob, key}, data, tag(data), id}), do: :ok, else: :exists end)
  end

  @impl true
  def upload_file(where, key, path, id), do: write(where, key, File.read!(path), id)

  @impl true
  def replace(_, key, data, tag, id) do
    sent("replace", key, fn ->
      case :ets.lookup(__MODULE__, {:blob, key}) do
        [{_, _, ^tag, _}] -> :ets.insert(__MODULE__, {{:blob, key}, data, tag(data), id}) && :ok
        _ -> :changed
      end
    end)
  end

  @impl true
  def writer(_, key) do
    step("read", key)

    case :ets.lookup(__MODULE__, {:blob, key}) do
      [{_, _data, _tag, id}] -> id
      [] -> nil
    end
  end

  @impl true
  def remove(_, key), do: sent("remove", key, fn -> :ets.delete(__MODULE__, {:blob, key}) && :ok end)

  @impl true
  def list(_, prefix) do
    step("list", prefix)
    list_all(prefix)
  end

  @impl true
  # A listing gives each blob's tag with its key, in the same step, as S3's ListObjectsV2 gives its ETag.
  def list_tagged_page(_, prefix, after_key, start_after) do
    step("list", prefix)
    {page, rest} = list_all(prefix) |> Enum.filter(&((after_key || start_after) == nil or &1 > (after_key || start_after))) |> Enum.split(@page)
    {for(key <- page, [{_, _data, tag, _id}] <- [:ets.lookup(__MODULE__, {:blob, key})], do: {key, tag}), if(rest != [], do: List.last(page))}
  end
  @impl true
  def folders(_, _prefix), do: []
  @impl true
  def size(_, key), do: with({:ok, data, _} <- read(nil, key), do: {:ok, byte_size(data)})
  @impl true
  # A link here is the blob's key: what the check's own stand-in for the code that sends and fetches by one (`OneCore.Sealed`'s) writes and reads.
  def link(_, key, mode, _filename), do: %{"method" => if(mode == :write, do: "PUT", else: "GET"), "url" => key, "headers" => %{}}
end
