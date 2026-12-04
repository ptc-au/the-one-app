defmodule OneCore.Edge do
  @moduledoc """
  A server at its network's edge: it signs what it asks there with its key, and shows a token that says why it's
  one of the network's own. The pieces of the edge check both (`core/edge/ask.ts`, `core/edge/presigner/presigner.ts`).
  """
  alias OneCore.{Iroh, Server}
  alias OneCore.Edge.Unreachable
  alias OpenTelemetryAPIExperimental.Histogram
  require Histogram
  require Logger
  require OpenTelemetry.Tracer, as: Tracer

  # The list this server is on: its owner's, whom it was started for.
  defp list, do: Application.get_env(:one_core, :owner, "network") <> "/"

  # A connection kept open with nothing sent on it for this many milliseconds is closed rather than used again
  # (Finch's `conn_max_idle_time`), as AWS's SDKs close theirs after a minute. Cloudflare, the edge's and R2's, closes
  # one that's idle for somewhere between 200 and 400 seconds (18 Nov), and a request sent as it does meets the close
  # ("closed the connection partway"). What's between a server and Cloudflare may forget an idle connection without
  # saying so, as a home router's NAT, or a laptop that slept or changed networks does, and a request sent on it is
  # answered by nothing ("didn't answer in time"). A new connection would have been answered at once, so one idle
  # this long costs a handshake rather than a failed try.
  @pool [conn_max_idle_time: 60_000]

  @doc """
  Sends `request`, as `Req.request!/1` takes it, to the network's edge or to what it hands out a link to, and
  gives the answer. Raises `Unreachable` with a sentence for whoever asked if it couldn't be reached
  or didn't answer, which isn't the fault of whatever asked. A request Req sends again (`retry`) says so only in
  this server's own log, at `info`: one answered at a later try worked, and one that failed every time raises,
  which is the error.

  One whose connection is closed partway is sent again at once on a new one (`run/1`), unless it says `resend:
  false`: one that changes something each time it's sent, which a second send could do twice.
  """
  def send!(request) do
    {resend, request} = Keyword.pop(request, :resend, true)

    request
    |> Keyword.update(:finch, @pool, &Keyword.merge(@pool, &1))
    |> Keyword.put(:retry_log_level, :info)
    |> Keyword.put(:adapter, if(resend, do: __MODULE__, else: Req.Finch))
    |> traced()
  rescue
    error in Req.TransportError ->
      host = URI.parse(to_string(request[:url])).host

      how =
        case error.reason do
          :timeout -> "didn't answer in time"
          :closed -> "closed the connection partway"
          :econnrefused -> "refused the connection"
          :nxdomain -> "isn't a name the internet knows"
          _ -> "couldn't be reached (#{Exception.message(error)})"
        end

      reraise Unreachable,
              "#{host} #{how}, so this server couldn't do what was asked. Check this server is online, then try again.",
              __STACKTRACE__
  end

  # Counts it in OpenTelemetry's HTTP client histogram, `http.client.request.duration` (method, who it went to, what they
  # answered or how it failed, never its path, headers or body), and, where it's part of a call, hook or other span, makes
  # it a client span under it. A server asks the edge and the bucket all the time on its own account (looking
  # at alarms, at a database's log), hundreds a minute that nothing asked for, so one outside any span is only counted.
  defp traced(request) do
    method = request |> Keyword.get(:method, :get) |> to_string() |> String.upcase()
    attributes = %{"http.request.method" => method, "server.address" => URI.parse(to_string(request[:url])).host}
    began = System.monotonic_time(:microsecond)

    try do
      response =
        if Tracer.current_span_ctx() == :undefined do
          Req.request!(request)
        else
          Tracer.with_span method, %{kind: :client, attributes: attributes} do
            response = Req.request!(request)
            Tracer.set_attribute("http.response.status_code", response.status)
            if response.status >= 500, do: Tracer.set_status(:error, "HTTP #{response.status}")
            response
          end
        end

      measured(began, Map.put(attributes, "http.response.status_code", response.status))
      response
    rescue
      error ->
        measured(began, Map.put(attributes, "error.type", inspect(error.__struct__)))
        reraise error, __STACKTRACE__
    end
  end

  defp measured(began, attributes),
    do: Histogram.record(:"http.client.request.duration", (System.monotonic_time(:microsecond) - began) / 1_000_000, attributes)

  @doc """
  Req's adapter for what's sent to the edge (`send!/1`), which sends a request whose connection was closed partway
  again, at once and once, on a new connection.

  Cloudflare closes connections partway, on its side: in the same minutes for servers in different places, and for
  unrelated networks (24 Nov). The connections this server keeps open to it go together: Req sending one again on
  another of them (`retry`) was closed too, 4 times over 7 s, while a new connection was answered at once. So it's sent again in a pool of its own (Finch's `pool_tag`), whose connections are made for
  that. Every request to the edge is safe to send again (reads, signs, a bucket's conditional writes and removals,
  and saying what this server is) but one that says otherwise (`send!/1`). What answers it is marked `resent`, so a
  conditional write refused then can tell whether its own first send made it (`OneCore.Bucket.S3`).
  """
  def run(request) do
    case Req.Finch.run(request) do
      {request, %Req.TransportError{reason: :closed}} ->
        Logger.info("#{request.url.host} closed the connection partway, so it's sent again on a new one")
        finch = Keyword.put(request.options.finch, :pool_tag, :resent)

        case Req.Finch.run(Req.Request.put_option(request, :finch, finch)) do
          {request, %Req.Response{} = response} -> {request, Req.Response.put_private(response, :resent, true)}
          failed -> failed
        end

      ran ->
        ran
    end
  end

  @doc """
  What the edge's answer says went wrong: the `detail` of its RFC 9457 Problem Details (`application/problem+json`, which
  Req leaves as text unless the request decoded it already), or none where it says nothing of the kind.
  """
  def detail(%{body: %{"detail" => detail}}) when is_binary(detail), do: detail

  def detail(%{body: body}) when is_binary(body) do
    case JSON.decode(body) do
      {:ok, %{"detail" => detail}} when is_binary(detail) -> detail
      _ -> nil
    end
  end

  def detail(_response), do: nil

  @doc """
  Sends `request` to `path` at the network's edge, signed by this server (`signed/2`), as `send!/1` does. One the
  edge refuses for this server's clock (`RequestTimeTooSkewed`, as S3 says) is signed again by the edge's clock, its
  `Date`, and sent once more, as AWS's SDKs do: the server keeps how far its clock is from the edge's for every ask
  after. What it signs is the request's body, or `signing` where the body isn't text.
  """
  def ask!(request, path, signing \\ nil) do
    signing = signing || request[:body] || ""
    ask = fn -> send!(Keyword.update(request, :headers, signed(path, signing), &(&1 ++ signed(path, signing)))) end
    response = ask.()
    if skewed?(response), do: ask.(), else: response
  end

  # Seconds from year 0 to 1970, by which Erlang's calendar counts.
  @unix_epoch 62_167_219_200

  # Whether the edge refused `response`'s ask for this server's clock, and if so, keeps how far that is from the
  # edge's. Its `Date` is to the second, so the edge's time is taken as the middle of that second.
  defp skewed?(%{status: 401} = response) do
    with "RequestTimeTooSkewed" <- code(response.body),
         [date] <- Req.Response.get_header(response, "date"),
         {{_, _, _}, {_, _, _}} = time <- :httpd_util.convert_request_date(String.to_charlist(date)) do
      edge = (:calendar.datetime_to_gregorian_seconds(time) - @unix_epoch) * 1000 + 500
      :persistent_term.put({__MODULE__, :skew}, edge - System.system_time(:millisecond))
      true
    else
      _ -> false
    end
  end

  defp skewed?(_response), do: false

  defp code(%{"code" => code}), do: code

  defp code(body) when is_binary(body) do
    case JSON.decode(body) do
      {:ok, %{"code" => code}} -> code
      _ -> nil
    end
  end

  defp code(_body), do: nil

  # The time by the edge's clock, in milliseconds: this server's, as far from it as the edge last said (`ask!/2`).
  defp now, do: System.system_time(:millisecond) + :persistent_term.get({__MODULE__, :skew}, 0)

  @doc """
  The headers of an ask of `path` there, with `body`: this server's signature of it, and its token.
  """
  def signed(path, body) do
    at = Integer.to_string(now())
    signature = sign("one/ask/1\n#{path}\n#{at}\n#{body}")
    [{"one-key", key()}, {"one-at", at}, {"one-signature", signature}, {"one-token", token()}]
  end

  @doc """
  A presigned path of `piece`'s `path` there, as S3's presigned URLs are, which whoever has it adds its own paths to:
  `<piece>/<key>/<at>/<signature><path>`, this server's signature of `<piece><path>` as an ask with no body, good for
  as long as an ask is (`core/edge/containers.ts`).
  """
  def presigned(piece, path) do
    at = Integer.to_string(now())
    "#{piece}/#{key()}/#{at}/#{sign("one/ask/1\n#{piece}#{path}\n#{at}\n")}#{path}"
  end

  @doc "This server's token: the list of servers it's on."
  def token, do: encode(%{list: list()})

  # How long a client's token lasts, in milliseconds. A client asks a server for the next half an hour before it
  # ends (`RENEW` in `core/client/src/lib.rs`), and one that's taken out of its network is given none: so it uses the
  # relay for an hour at most after that.
  @lasts :timer.hours(1)

  @doc "A token for the client whose key is `client`: this server's word for it, for an hour."
  def token(client) do
    until = now() + @lasts
    encode(%{list: list(), by: key(), until: until, signature: sign("one/token/1\n#{client}\n#{list()}\n#{until}")})
  end

  defp encode(token), do: Base.url_encode64(JSON.encode!(token), padding: false)

  defp key do
    {:ok, key} = Iroh.key(Server.key_file())
    key
  end

  defp sign(message) do
    {:ok, signature} = Iroh.sign(Server.key_file(), message)
    signature
  end
end
