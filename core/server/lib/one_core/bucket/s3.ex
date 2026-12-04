defmodule OneCore.Bucket.S3 do
  @moduledoc """
  A bucket that speaks S3, such as Cloudflare R2. A server whose environment has the bucket's keys (`BUCKET`, its S3
  address with the bucket's name as its path, `ACCESS_KEY_ID` and `SECRET_ACCESS_KEY`, as its machine's env file
  holds them) sends each request to the bucket itself, signed with them (AWS Signature Version 4).

  One with none asks the presigner at the network's address, `where`, which signs that one request if this server is
  on the list of whoever the blob belongs to, and the server sends what was signed. A read or a list the presigner
  sends itself, and answers with what the bucket answered, so it's one trip across the internet rather than two.

  A write or a replace the presigner sends itself too where the edge speaks protocol 7 (`OneCore.Protocol`), unless the
  blob is too large for a Worker's request, so it's one trip as well. Otherwise it signs one, and the server sends it.

  Either way a write goes only with its condition, so the bucket itself refuses one that would overwrite. A blob's
  tag is its ETag. What the presigner won't sign for this server raises `OneCore.Bucket.Refused`, and a presigner or
  bucket that can't be reached `OneCore.Edge.Unreachable`.
  """
  @behaviour OneCore.Bucket
  import SweetXml, only: [sigil_x: 2, parse: 1, xpath: 2, xpath: 3]
  alias OneCore.{Cache, Edge}
  alias OneCore.Bucket.Prefetch

  @impl true
  def read(address, key) do
    case send_request(address, %{read: key}) do
      %{status: 200, body: data} = got -> {:ok, data, tag(got)}
      %{status: 404} -> :absent
      refused -> raise refusal(refused)
    end
  end

  @impl true
  def download_file(address, key, path) do
    {:ok, file} = :file.open(path, [:write, :raw, :binary])

    try do
      case send_request(address, %{read: key}, into: &received(file, &1, &2)) do
        %{status: 200, body: data} = got ->
          # One the server was given as it started (`Prefetch`) came whole.
          :ok = :file.write(file, data)
          {:ok, tag(got)}

        %{status: 404} ->
          :absent

        refused ->
          raise refusal(refused)
      end
    after
      :file.close(file)
    end
  end

  # Writes what's received of a blob to `file` as it comes, from its start again for each try, and collects the
  # process's garbage for each part: a part is let go as soon as it's written, but freed only once the process is
  # collected, which one with a small heap seldom is (Erlang's "binary leak"). What answered anything but 200 is kept,
  # to say why.
  defp received(file, {:data, data}, {request, %{status: 200} = response}) do
    if Req.Response.get_private(response, :written) == nil do
      {:ok, 0} = :file.position(file, 0)
      :ok = :file.truncate(file)
    end

    :ok = :file.write(file, data)
    :erlang.garbage_collect()
    {:cont, {request, Req.Response.put_private(response, :written, true)}}
  end

  defp received(_file, {:data, data}, {request, response}), do: {:cont, {request, %{response | body: response.body <> data}}}

  # A batch of reads (`read_all/2`) sends at most this many at once, and the rest wait their turn, however long. A
  # server that starts asks for hundreds at once, and an uplink at home that's sent them all stalls every one of them
  # past its timeout. Each one's timeout runs from when it's sent.
  @at_once 16

  # How many connections the pool keeps to the presigner, and as many to the bucket: what the calls running at once
  # ask beside each other, each batch at most `@at_once`. At 16, a second with more (PTC, 3 Dec: 396 seconds of 12 h,
  # with 30% of its requests, as clients asked for pages and databases caught up together) had every request wait its
  # turn, 0.3 to 1.2 s where one takes 70 ms.
  @connections 64

  # Each read is a trip across the internet, so they're made together, `@at_once` at a time: a day of Telemetry is
  # some 700 blobs, and a process each, all asking at once, only waited on the pool while holding everything they'd
  # read. One that couldn't be made is raised as it would be alone.
  @impl true
  def read_all(address, keys) do
    read = fn key ->
      try do
        {:read, read(address, key)}
      rescue
        error -> {:raised, error, __STACKTRACE__}
      end
    end

    for {:ok, outcome} <- Task.async_stream(keys, read, max_concurrency: @at_once, timeout: :infinity) do
      case outcome do
        {:read, read} -> read
        {:raised, error, stacktrace} -> reraise error, stacktrace
      end
    end
  end

  @impl true
  def write(address, key, data, id) do
    Prefetch.wrote(key)
    case put(address, %{write: key, id: id}, data) do
      %{status: 200} -> :ok
      %{status: 412} = refused -> if resent?(refused), do: :maybe, else: :exists
      refused -> raise refusal(refused)
    end
  end

  # A file is written as a blob is, but sent a part at a time (`body/1`), always as the presigner signs it: through the
  # edge, its Worker would hold it whole.
  @impl true
  def upload_file(address, key, path, id), do: write(address, key, {:file, path}, id)

  @impl true
  def replace(address, key, data, tag, id) do
    Prefetch.wrote(key)
    case put(address, %{replace: key, tag: tag, id: id}, data) do
      %{status: 200} -> :ok
      %{status: status} = refused when status in [404, 412] -> if resent?(refused), do: :maybe, else: :changed
      refused -> raise refusal(refused)
    end
  end

  # A write sent again, as one whose connection was closed partway is (`OneCore.Edge.run/1`), is refused if its first
  # send was made.
  defp resent?(refused), do: Req.Response.get_private(refused, :resent) == true

  # The presigner writes (or signs a write) with its `id`, which the bucket keeps with the blob (`x-amz-meta-one-write`), and says
  # it with a read (`one-write`).
  @impl true
  def writer(address, key) do
    case send_request(address, %{read: key}) do
      %{status: 200} = got -> got |> Req.Response.get_header("one-write") |> List.first()
      %{status: 404} -> nil
      refused -> raise refusal(refused)
    end
  end

  @impl true
  def list(address, prefix), do: for({key, _tag} <- all_tagged(address, prefix), do: key)

  defp all_tagged(address, prefix, next \\ nil) do
    {here, next} = list_tagged_page(address, prefix, next, nil)
    if next, do: here ++ all_tagged(address, prefix, next), else: here
  end

  # A bucket lists the folders just under a prefix as its common prefixes, a thousand at a time.
  @impl true
  def folders(address, prefix, next \\ nil) do
    case send_request(address, %{list: prefix, after: next, folders: true}) do
      %{status: 200, body: listed} ->
        listed = parse(listed)
        here = xpath(listed, ~x"/ListBucketResult/CommonPrefixes/Prefix/text()"ls)

        case xpath(listed, ~x"/ListBucketResult/NextContinuationToken/text()"s) do
          "" -> here
          next -> here ++ folders(address, prefix, next)
        end

      refused ->
        raise refusal(refused)
    end
  end

  # A bucket lists a thousand keys at a time, each with its ETag, as a read gives it, and says where the next ones
  # start.
  @impl true
  def list_tagged_page(address, prefix, next, start_after) do
    ask = if start_after && !next, do: %{list: prefix, start_after: start_after}, else: %{list: prefix, after: next}

    case send_request(address, ask) do
      %{status: 200, body: listed} ->
        listed = parse(listed)
        here = xpath(listed, ~x"/ListBucketResult/Contents"l, key: ~x"./Key/text()"s, tag: ~x"./ETag/text()"s)
        next = xpath(listed, ~x"/ListBucketResult/NextContinuationToken/text()"s)
        {for(%{key: key, tag: tag} <- here, do: {key, tag}), if(next != "", do: next)}

      refused ->
        raise refusal(refused)
    end
  end

  @impl true
  def remove(address, key) do
    Prefetch.wrote(key)
    case request(address, %{remove: key}) do
      %{status: status} when status in [200, 204] -> :ok
      refused -> raise refusal(refused)
    end
  end

  # A blob's size is listed with its key.
  @impl true
  def size(address, key) do
    case send_request(address, %{list: key}) do
      %{status: 200, body: listed} ->
        case xpath(listed, ~x"/ListBucketResult/Contents[Key='#{key}']/Size/text()"io) do
          nil -> :absent
          size -> {:ok, size}
        end

      refused ->
        raise refusal(refused)
    end
  end

  # A link is one request to the bucket as the presigner signs it, which works for a minute.
  @impl true
  def link(address, key, mode, filename), do: link(keys(), address, key, mode, filename)

  defp link(%{} = s3, _address, key, mode, filename) do
    {method, url, headers} = s3_request(s3, %{mode => key, filename: filename})
    query = URI.decode_query(url.query || "") |> Enum.to_list()

    signed =
      Req.Utils.aws_sigv4_url(
        sigv4(s3) ++ [datetime: DateTime.utc_now(), method: method, url: %{url | query: nil}, headers: headers, query: query, expires: 60]
      )

    %{method: method |> to_string() |> String.upcase(), url: to_string(signed), headers: Map.new(headers)}
  end

  defp link(nil, address, key, mode, filename) do
    ask = if filename, do: %{mode => key, filename: filename}, else: %{mode => key}
    %{"method" => method, "url" => url, "headers" => headers} = signed(address, ask, :transient)
    %{method: method, url: url, headers: headers}
  end

  # A read changes nothing, so one the internet lost or held up is asked for again. The presigner and the bucket start
  # answering a read well within a second, so one they've said nothing of for this many milliseconds is taken as lost.
  @reads_within 5_000

  # Has the presigner send `ask`, a read or a list, and gives what the bucket answered. What the presigner says
  # itself, why it won't, is JSON, and is raised.
  # As the server starts, the program keeping it running may have asked it already (`OneCore.Bucket.Prefetch`).
  # `options` are Req's, as `into:`.
  defp send_request(address, ask, options \\ []), do: send_request(keys(), address, ask, options)

  defp send_request(%{} = s3, _address, ask, options) do
    with :ask <- Prefetch.take(JSON.encode!(ask)) do
      direct(s3, ask, nil, [retry: :transient, receive_timeout: @reads_within] ++ options)
    else
      {:ok, response} -> response
    end
  end

  defp send_request(nil, address, ask, options) do
    ask = JSON.encode!(ask)

    response =
      with :ask <- Prefetch.take(ask) do
        sent(
          [
            method: :post,
            url: address <> "/presigner/read",
            body: ask,
            retry: :transient,
            decode_body: false,
            compressed: false,
            receive_timeout: @reads_within
          ] ++ options,
          "/presigner/read"
        )
      else
        {:ok, response} -> response
      end

    case Req.Response.get_header(response, "content-type") do
      ["application/problem+json" <> _] -> raise refused_by(address, response.status, Edge.detail(response))
      _ -> response
    end
  end

  # The bucket answers a write once it has all of it, and starts well within a second, so one it's said nothing of for
  # this many milliseconds, and this many more for each kilobyte sent, is taken as lost. `OneCore.Bucket` sends a
  # write that was lost again, so a write's own tries are three of these, not more.
  @writes_within 9_000

  # Has the presigner sign `ask`, a write or a removal, and sends what it signed. `OneCore.Bucket` asks again for a
  # write or a removal that was lost, signing it anew, so a sign that was lost isn't asked for again here.
  defp request(address, ask, data \\ nil), do: request(keys(), address, ask, data)

  defp request(%{} = s3, _address, ask, data), do: direct(s3, ask, data, receive_timeout: @writes_within + div(size(data), 1000))

  defp request(nil, address, ask, data) do
    %{"method" => method, "url" => url, "headers" => headers} = signed(address, ask, false)
    {body, length} = body(data)

    sent(
      method: method |> String.downcase() |> String.to_existing_atom(),
      url: url,
      headers: Enum.to_list(headers) ++ length,
      body: body,
      decode_body: false,
      compressed: false,
      receive_timeout: @writes_within + div(size(data), 1000)
    )
  end

  # What's sent as a request's body: a blob, or a file a part at a time, which says its length, as a body that streams
  # has to. Each part is collected once it's sent, as one received is (`received/3`).
  defp body({:file, path}),
    do: {path |> File.stream!(1_048_576) |> Stream.each(fn _part -> :erlang.garbage_collect() end), [{"content-length", "#{size({:file, path})}"}]}

  defp body(data), do: {data, []}

  defp size({:file, path}), do: File.stat!(path).size
  defp size(data), do: byte_size(data || "")

  # The edge takes a request's body up to 100 MB (Cloudflare's limit on a Worker's requests, on Free and Pro), so a blob
  # larger than this is sent to the bucket by what's signed, as before.
  @through_edge 50_000_000

  # How long the protocol the edge speaks is believed, in milliseconds: it changes when the edge is deployed.
  @edge_speaks 60_000

  # Has the presigner send a write or a replace, `ask`, with `data` as its body, and gives what the bucket answered, as
  # `request/3` does. The ask is signed in a header (`one-ask`), as the body isn't text. An edge from before protocol 7
  # answers a write as a 404, so it's asked only where it said it speaks 7.
  defp put(address, ask, data) do
    if keys() == nil and is_binary(data) and byte_size(data) <= @through_edge and edge_speaks?(7) do
      ask = Base.url_encode64(JSON.encode!(ask), padding: false)

      response =
        sent(
          [
            method: :put,
            url: address <> "/presigner/write",
            headers: [{"one-ask", ask}],
            body: data,
            decode_body: false,
            compressed: false,
            receive_timeout: @writes_within + div(byte_size(data), 1000)
          ],
          "/presigner/write",
          ask
        )

      case Req.Response.get_header(response, "content-type") do
        ["application/problem+json" <> _] -> raise refused_by(address, response.status, Edge.detail(response))
        _ -> response
      end
    else
      request(address, ask, data)
    end
  end

  # Whether the network's edge speaks protocol `newest` or later (`OneCore.Servers.edge/1`), as last asked, which a server
  # does before it has a `Cache` that waits for one asking (`OneCore.Application`): so two asking at once both ask. One
  # that can't be reached isn't believed to, and that isn't kept.
  defp edge_speaks?(newest) do
    speaks =
      with nil <- Cache.get(__MODULE__, :edge_speaks) do
        case OneCore.Servers.edge() do
          %{"protocol" => %{"newest" => speaks}} ->
            Cache.put(__MODULE__, :edge_speaks, speaks, @edge_speaks)
            speaks

          _ ->
            0
        end
      end

    speaks >= newest
  end

  # A sign changes nothing, so one the internet lost or held up is asked for again where `retry` says so, as Req asks a
  # read again. The presigner answers well within a second, so one that hasn't come in this many milliseconds is
  # taken as lost.
  @signs_within 5_000

  defp signed(address, ask, retry) do
    ask = JSON.encode!(ask)
    request = [method: :post, url: address <> "/presigner/sign", body: ask, retry: retry, receive_timeout: @signs_within]

    case sent(request, "/presigner/sign") do
      %{status: 200, body: %{"method" => _method} = signed} -> signed
      %{status: status} = refused when status in 400..499 -> raise refused_by(address, status, Edge.detail(refused) || "it said nothing")
      refused -> raise refusal(refused)
    end
  end

  # What's raised when the presigner at `address` won't: `OneCore.Bucket.Refused` for a server on no list that may.
  defp refused_by(address, 403, why),
    do: %OneCore.Bucket.Refused{message: "The presigner at #{address} refused: #{why}"}

  defp refused_by(address, _status, why), do: %RuntimeError{message: "The presigner at #{address} refused: #{why}"}

  @pool [finch: [size: @connections, pool_timeout: :infinity]]

  # Sends `ask` to the bucket itself, signed with its keys, as the presigner sends it (`request` in
  # `core/edge/presigner/presigner.ts`), and gives what the bucket answered, a write's name as a read says it
  # (`one-write`).
  defp direct(s3, ask, data, options) do
    {method, url, headers} = s3_request(s3, ask)
    {body, length} = body(data)

    response =
      sent(
        [method: method, url: url, headers: headers ++ length, body: body, aws_sigv4: sigv4(s3), decode_body: false, compressed: false] ++
          options
      )

    case Req.Response.get_header(response, "x-amz-meta-one-write") do
      [id] -> Req.Response.put_header(response, "one-write", id)
      [] -> response
    end
  end

  # The request to the bucket that `ask` is: its method, URL and headers, its condition among them.
  defp s3_request(%{bucket: bucket}, ask) do
    {operation, key} = Enum.find_value([:read, :write, :replace, :list, :remove], &(Map.has_key?(ask, &1) && {&1, ask[&1]}))
    blob = URI.parse(bucket <> "/" <> Enum.map_join(String.split(key, "/"), "/", &URI.encode(&1, fn char -> URI.char_unreserved?(char) end)))

    url =
      case {operation, ask} do
        {:list, _} ->
          listed = [{"list-type", "2"}, {"prefix", key}] ++ if(ask[:after], do: [{"continuation-token", ask[:after]}], else: []) ++
              if(ask[:start_after], do: [{"start-after", ask[:start_after]}], else: []) ++ if(ask[:folders], do: [{"delimiter", "/"}], else: [])
          %{URI.parse(bucket) | query: URI.encode_query(listed, :rfc3986)}

        {:read, %{filename: filename}} when is_binary(filename) ->
          %{blob | query: URI.encode_query([{"response-content-disposition", "attachment; filename*=UTF-8''#{URI.encode(filename, &URI.char_unreserved?/1)}"}], :rfc3986)}

        _ ->
          blob
      end

    headers =
      case operation do
        :write -> [{"if-none-match", "*"}]
        :replace -> [{"if-match", ask.tag}]
        _ -> []
      end

    headers = if ask[:id], do: headers ++ [{"x-amz-meta-one-write", ask.id}], else: headers
    method = %{remove: :delete, write: :put, replace: :put}[operation] || :get
    {method, url, headers}
  end

  @doc "The bucket's keys, as this server's environment has them, or `nil` where it has none."
  def keys do
    with bucket when is_binary(bucket) <- System.get_env("BUCKET"),
         do: %{bucket: bucket, access_key_id: System.fetch_env!("ACCESS_KEY_ID"), secret_access_key: System.fetch_env!("SECRET_ACCESS_KEY")}
  end

  defp sigv4(s3), do: [access_key_id: s3.access_key_id, secret_access_key: s3.secret_access_key, service: :s3, region: "auto"]

  defp sent(request), do: Edge.send!(request ++ @pool)

  # An ask of the presigner at `path`, signed (`OneCore.Edge.ask!/2`). It's signed before it waits its turn, which
  # under heavy load is longer than a minute: the edge takes a signature that's 15 minutes old.
  defp sent(request, path), do: Edge.ask!(request ++ @pool, path)

  # The same, signing `signing` where the request's body isn't text.
  defp sent(request, path, signing), do: Edge.ask!(request ++ @pool, path, signing)

  defp tag(got), do: got |> Req.Response.get_header("etag") |> hd()

  # What's raised for an answer that isn't what was asked: `OneCore.Edge.Unreachable` for a bucket or presigner that
  # failed itself (a 5xx, as R2's `ServiceUnavailable` while it's busy) or a conditional write that met another (S3's
  # 409, which it says to send again: https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html),
  # which `OneCore.Bucket` sends again, and the
  # bucket's own word for anything else. An S3 error's body is XML, of which its `Code` says what it was.
  defp refusal(%{status: status, body: body}) when status >= 500 or status == 409,
    do: %OneCore.Edge.Unreachable{message: "#{answered(status, body)}, so this server couldn't do what was asked. Try again in a moment."}

  defp refusal(%{status: status, body: body}), do: %RuntimeError{message: answered(status, body)}

  defp answered(status, body) do
    case is_binary(body) && Regex.run(~r{<Code>([^<]+)</Code>}, body, capture: :all_but_first) do
      [code] -> "The bucket answered #{status} #{code}"
      _ -> "The bucket answered #{status}: #{inspect(body)}"
    end
  end
end
