defmodule OneCore.Bucket do
  @moduledoc """
  All that's asked of a network's bucket: a blob is read, a few at once too, written only if absent, replaced only if unchanged,
  listed and removed. A blob's key is a path, and its first parts say whose it is. For a blob that's large, the
  bucket gives a short-lived link, which a server hands to a client to read it or write it with.

  Which bucket a server uses is its `:bucket` setting, `{module, where}`.
  """

  alias OneCore.Edge

  @type key :: String.t()
  @typedoc "What `read` gives so that `replace` can tell whether the blob changed since."
  @type tag :: term
  @typedoc "A web request that reads or writes one blob, for a minute: whoever is handed it sends it as it says."
  @type link :: %{method: String.t(), url: String.t(), headers: %{optional(String.t()) => String.t()}}
  @typedoc """
  What one write or replace is called, the same each time it's sent, kept with the blob it makes (`writer`): so a
  write refused after an earlier send of it that may have landed is told from another's with the same bytes.
  """
  @type id :: String.t()

  @callback read(where :: term, key) :: {:ok, binary, tag} | :absent
  @callback read_all(where :: term, [key]) :: [{:ok, binary, tag} | :absent]
  @callback download_file(where :: term, key, path :: Path.t()) :: {:ok, tag} | :absent
  @doc "`:maybe` is refused after a send of this same write that may have landed, as one sent again on a new connection."
  @callback write(where :: term, key, binary, id) :: :ok | :exists | :maybe
  @callback upload_file(where :: term, key, path :: Path.t(), id) :: :ok | :exists | :maybe
  @callback replace(where :: term, key, binary, tag, id) :: :ok | :changed | :maybe
  @doc "The `id` of the write that made the blob at `key`, or `nil` for one made by none that said one, or none there."
  @callback writer(where :: term, key) :: id | nil
  @callback list(where :: term, prefix :: String.t()) :: [key]
  @callback folders(where :: term, prefix :: String.t()) :: [String.t()]
  @doc """
  A page of the keys starting with `prefix` and their tags, in order, and where the next page starts, or `nil` at the
  last. The first page (`next` `nil`) starts after the key `start_after`, where it's given, as S3's `start-after` does.
  """
  @callback list_tagged_page(where :: term, prefix :: String.t(), next :: String.t() | nil, start_after :: key | nil) :: {[{key, tag}], String.t() | nil}
  @callback remove(where :: term, key) :: :ok
  @callback size(where :: term, key) :: {:ok, non_neg_integer} | :absent
  @callback link(where :: term, key, :read | :write, filename :: String.t() | nil) :: link

  defmodule Refused do
    @moduledoc "What a bucket raises when it won't do what was asked for the server asking: it's on no list that may."
    defexception [:message]
  end

  defmodule Ambiguous do
    @moduledoc """
    What a write raises when whether it was made isn't known, as CockroachDB's ambiguous result: it was refused after
    an earlier send of it may have landed, and what's there now is another's, which may have come after it.
    """
    defexception [:message]
  end

  @doc """
  Whether `key` is a blob's key, or a part of one, as an artifact's name or a blob's name in it: `:ok`, or `{:error,
  why}`. It's parts joined by /, none empty or starting with a dot, so it can't step outside where it's put or name
  what's hidden there.
  """
  def check_key(key) do
    if is_binary(key) and Enum.all?(String.split(key, "/"), &(&1 =~ ~r/^[^.]/)),
      do: :ok,
      else: {:error, "#{inspect(key)} isn't parts joined by /, none empty or starting with a dot"}
  end

  @doc "`key`, where it's a blob's key (`check_key/1`), or else raises why not."
  def key!(key) do
    with {:error, why} <- check_key(key), do: raise(ArgumentError, why)
    key
  end

  @doc "A blob and its tag."
  def read(key), do: bucket(:read, [key])

  @doc "Each of several blobs, as `read/1` gives it, in order. A bucket that's far away reads them all at once."
  def read_all(keys), do: bucket(:read_all, [keys])

  @doc """
  Reads a blob into the file at `path`, as S3's SDKs download one to a file, and gives its tag as `read/1` does, or
  `:absent`. However large the blob, only a little of it is held at once.
  """
  def download_file(key, path), do: bucket(:download_file, [key, path])

  @doc "Writes a blob only if there's none at `key`. Raises `Ambiguous` where whether it did isn't known."
  def write(key, data) do
    id = id()
    fused(fn -> sent(&conditionally(:write, [key, data], id, &1)) end)
  end

  @doc """
  Writes the file at `path` as a blob only if there's none at `key`, as `write/2` does, as S3's SDKs upload one from a
  file: however large it is, only a little of it is held at once.
  """
  def upload_file(key, path) do
    id = id()
    fused(fn -> sent(&conditionally(:upload_file, [key, path], id, &1)) end)
  end

  @doc "Replaces a blob only if it's still the one `tag` was read with. Raises `Ambiguous` where whether it did isn't known."
  def replace(key, data, tag) do
    id = id()
    fused(fn -> sent(&conditionally(:replace, [key, data, tag], id, &1)) end)
  end

  @doc "The keys starting with `prefix`, in order."
  def list(prefix), do: bucket(:list, [prefix])

  @doc "The folders just under `prefix`, which ends in `/`, each as `<prefix><name>/`, in order: `users/` lists each user's."
  def folders(prefix), do: bucket(:folders, [prefix])

  @doc """
  The keys starting with `prefix`, in order, each with its blob's tag, as `read/1` gives it: a blob whose tag is the
  same as when it was last read is the same blob, so what keeps a copy of blobs reads only those that changed.
  """
  def list_tagged(prefix), do: prefix |> stream_tagged() |> Enum.concat()

  @doc """
  What `list_tagged/1` lists, as the pages the bucket gives, each a list asked for as it's reached, from after the key
  `start_after` where it's given: so what lists a page at a time can carry on after the last page it got through.
  """
  def stream_tagged(prefix, start_after \\ nil) do
    Stream.resource(
      fn -> :first end,
      fn
        nil ->
          {:halt, nil}

        next ->
          {page, next} = bucket(:list_tagged_page, [prefix, if(next == :first, do: nil, else: next), start_after])
          {[page], next}
      end,
      fn _ -> :ok end
    )
  end

  @doc """
  The key of `name` among what the network's servers make again when it's missing, as a build cache is: what an app
  was compiled to, an app's icon. It's all under one prefix, `cache/`, which backups leave out (`remade/0`).
  """
  def cache(name), do: "cache/" <> name

  @doc """
  The prefixes of what the network's servers make again when it's missing, which backups leave out: `cache/`, and the
  apps' container images (`containers/`, `OneCore.Container.Image`), which each app's release has, or its deploy builds.
  """
  def remade, do: [cache(""), "containers/"]

  @doc "Removes a blob. Nothing brings it back, so only what nothing reads any more is removed."
  def remove(key), do: fused(fn -> sent(fn _tried -> backend(:remove, [key]) end) end)

  @doc """
  How many bytes a blob is, or `:absent`. The bucket gives a size only in a list, its dearest kind of request: to know
  a blob is there, read it (`read/1`), as what's small is.
  """
  def size(key), do: bucket(:size, [key])

  @doc """
  Moves every blob under the prefix `from` to the same names under `to`, both ending in `/`, byte for byte, and then
  removes them from `from`. A blob there already at `to` is left if it's the same, as when a move that was cut short is
  finished, and raises if it isn't, removing nothing.
  """
  def move(from, to) do
    blobs = list(from)
    at = &(to <> String.replace_prefix(&1, from, ""))

    copied =
      Task.async_stream(
        blobs,
        fn blob ->
          with {:ok, data, _tag} <- read(blob),
               :exists <- write(at.(blob), data),
               {:ok, other, _tag} when other != data <- read(at.(blob)),
               do: "#{at.(blob)} is there already, and isn't the same",
               else: (_ -> nil)
        end,
        max_concurrency: 16,
        timeout: :infinity
      )

    with [why | _] <- for({:ok, why} when is_binary(why) <- copied, do: why), do: raise(why)
    Task.async_stream(blobs, &remove/1, max_concurrency: 16, timeout: :infinity) |> Stream.run()
  end

  @doc """
  A short-lived link to a blob, for something large: to read it, or to write it only if there's none at `key`.
  A server hands it to a client, which reads or writes the bucket with it and nothing else. A read's `filename` is
  what a browser saves the blob as (S3's `ResponseContentDisposition`), where its key isn't a file's name.
  """
  def link(key, mode, filename \\ nil) when mode in [:read, :write], do: bucket(:link, [key, mode, filename])

  @doc """
  Changes a blob in one step: `change` is given what's there, or `nil` for nothing, and gives what's to be there,
  what's there already to write nothing, or `{:error, why}` to change nothing. If someone else wrote it meanwhile,
  `change` is given theirs and asked again, so neither change is lost: a bucket offers only writes on a condition
  (ETags, as S3 and R2 do), so that's how a change to what's there is made. Gives `:ok` or `{:error, why}`.
  """
  def update(key, change) do
    {was, tag} = with {:ok, was, tag} <- read(key), do: {was, tag}, else: (:absent -> {nil, nil})

    case change.(was) do
      {:error, why} -> {:error, why}
      ^was -> :ok
      now -> if(tag, do: replace(key, now, tag), else: write(key, now)) |> updated(key, change)
    end
  end

  defp updated(:ok, _key, _change), do: :ok
  defp updated(_changed, key, change), do: update(key, change)

  # A bucket that didn't answer a write may still have made it: R2 says so of a conditional write whose answer was
  # lost (https://developers.cloudflare.com/r2/reference/consistency/). Sending one again is safe, since the bucket
  # refuses it if anything got there first, its own earlier try too. So a write is sent again, and one refused after
  # a try that may have landed is made if the blob there is the one it wrote, by its `id`: the same bytes may be
  # another's. Where it's another's, that one may have come first or after this one landed, which nothing says, so
  # it's `Ambiguous`. A removal is the same however often it's sent. Each is sent at most this often, as one call: the
  # fuse hears only how the last try went (`fused/1`).
  @tries 3

  # R2 answers 503 ServiceUnavailable for a while when it's busy, and asks for such a request to be sent again after
  # a wait that grows each time, by a random part of it so that servers that failed together don't all try again
  # together (exponential backoff with full jitter). So the wait before try `n` is up to `@backoff` times 2^(n-2) ms.
  @backoff 1_000

  defp sent(tried \\ 1, send) do
    send.(tried)
  rescue
    unreachable in Edge.Unreachable ->
      if tried == @tries, do: reraise(unreachable, __STACKTRACE__)
      Process.sleep(:rand.uniform(@backoff * 2 ** (tried - 1)))
      sent(tried + 1, send)
  end

  defp conditionally(function, [key | _] = arguments, id, tried) do
    case backend(function, arguments ++ [id]) do
      :ok -> :ok
      :maybe -> made(key, id)
      _refused when tried > 1 -> made(key, id)
      refused -> refused
    end
  end

  defp made(key, id) do
    if backend(:writer, [key]) != id do
      raise Ambiguous,
            "The bucket didn't say whether it wrote #{key}: it refused this write once it was sent again, and what's " <>
              "there is another's. Read it again before doing it again."
    end

    :ok
  end

  # What a write is called (`id`): 16 random bytes, which no other write has.
  defp id, do: Base.url_encode64(:crypto.strong_rand_bytes(16), padding: false)

  defp bucket(function, arguments), do: fused(fn -> backend(function, arguments) end)

  defp backend(function, arguments) do
    {module, where} = Application.fetch_env!(:one_core, :bucket)
    apply(module, function, [where | arguments])
  end

  # A bucket that couldn't be reached raises `OneCore.Edge.Unreachable`, since what isn't on this machine is reached
  # through the network's edge. A call that did, after its own tries, melts `bucket_fuse` (`OneCore.Bucket.Fuse`),
  # and while it's blown every call fails at once rather than each waiting through its own retries and timeouts.
  defp fused(call) do
    if :fuse.ask(:bucket_fuse, :async_dirty) == :blown do
      raise Edge.Unreachable,
            "The bucket can't be reached just now, so this server couldn't do what was asked. Try again in a moment."
    end

    try do
      call.()
    rescue
      unreachable in Edge.Unreachable ->
        :fuse.melt(:bucket_fuse)
        reraise unreachable, __STACKTRACE__
    end
  end

  # A blob every server may read, which a network has from its first server on: reading it is asking whether the
  # bucket answers at all.
  @probed "network/servers"

  @doc """
  Whether the bucket answers, asked past `bucket_fuse`: what a blown fuse is reset by (`OneCore.Bucket.Fuse`). An
  answer of any kind is one, a refusal or the bucket's own error too: only not reaching it isn't.
  """
  def answers? do
    backend(:read, [@probed])
    true
  rescue
    Edge.Unreachable -> false
    _answered -> true
  end

  defmodule Fuse do
    @moduledoc """
    `bucket_fuse`, `:fuse`'s circuit breaker for the bucket, as Resilience4j's and the AWS SDKs' are: `ok`, and
    `blown` once calls fail too often, after which one call at a time asks whether the bucket answers again
    (`OneCore.Bucket.answers?/0`), every `@probe`, and nothing else is let through until one does (half-open). Then
    it's `ok`, and whoever installed it is told (`install/1`): a server that couldn't reach the bucket may have
    missed being told something meanwhile, so it looks again then.

    The probe holds the fuse blown with `:fuse.circuit_disable/1` while it asks, which stops `:fuse`'s own timer
    from letting every call through at once while the bucket may still be away, and `:fuse.circuit_enable/1` closes
    it.
    """
    @behaviour :gen_event
    require Logger

    # A call that fails has already been sent again: a read by Req up to three more times, a write by
    # `OneCore.Bucket` twice. One such failure is a request that met a connection closing, or a server's own network
    # dropping for a moment, and the next call is answered. So the fuse blows only on more than `@failures` within
    # `@within` milliseconds, a rate that only a bucket that's away keeps up.
    @failures 4
    @within 10_000

    # How often, in milliseconds, a blown fuse asks whether the bucket answers. Its own timer is as long, though the
    # probe stops it first: `:fuse` takes no fuse without one.
    @probe 5_000

    @doc "Installs `bucket_fuse`, and this handler of what it does, which runs `back` in a process of its own each time it's `ok` again."
    def install(back) do
      :ok = :fuse.install(:bucket_fuse, {{:standard, @failures, @within}, {:reset, @probe}})
      :ok = :fuse_event.add_handler(__MODULE__, {:ok, back})
    end

    @impl true
    def init(state), do: {:ok, state}

    # Holding it blown blows it again, which is heard here too, as `:blown` while it's `:blown` already.
    @impl true
    def handle_event({:bucket_fuse, :blown}, {:ok, back}) do
      Task.start(&probe/0)
      {:ok, {:blown, back}}
    end

    def handle_event({:bucket_fuse, :ok}, {:blown, back}) do
      Task.start(back)
      {:ok, {:ok, back}}
    end

    def handle_event(_event, state), do: {:ok, state}

    @impl true
    def handle_call(_request, state), do: {:ok, :ok, state}

    defp probe do
      :ok = :fuse.circuit_disable(:bucket_fuse)
      Logger.warning("The bucket can't be reached: nothing is asked of it until it answers, which is asked every #{div(@probe, 1000)} s")
      asked()
    end

    defp asked do
      Process.sleep(@probe)
      if OneCore.Bucket.answers?(), do: :ok = :fuse.circuit_enable(:bucket_fuse), else: asked()
    end
  end
end
