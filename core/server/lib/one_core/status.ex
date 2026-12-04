defmodule OneCore.Status do
  @moduledoc """
  An error as Google's AIP-193 has one, `google.rpc.Status` in its JSON form: a `code` (one of the 17 canonical
  codes, `google/rpc/code.proto`), a `message` for a person, and `details`: `ErrorInfo` (a `reason`, UPPER_SNAKE_CASE,
  what went wrong in the `domain` that says it, an app or `core`, with `metadata`), `RetryInfo` (`retryDelay`, when to
  ask again) and `RequestInfo` (`requestId`, the call's trace id, which Telemetry finds it by).

  It's the `data` of every JSON-RPC error a server answers (JSON-RPC's own `code` stays what the spec and MCP say), and
  `_meta.error` of a tool's answer that's an error (`isError`), as `google.longrunning.Operation` has an `error`. What
  a client does with it is the code's to say: `UNAVAILABLE` is asked again, after `retryDelay` where it says one,
  `PERMISSION_DENIED` never (AIP-194). The TypeScript and Rust types are `core/ui/src/status.ts` and
  `core/client/src/status.rs`.

  Apps never make up kinds of error, only reasons: `raise OneCore.Status.Error, code: :unavailable, reason:
  "MAC_ASLEEP", message: "The Mac that runs this is asleep"`.
  """

  require Logger

  @codes %{
    ok: 0,
    cancelled: 1,
    unknown: 2,
    invalid_argument: 3,
    deadline_exceeded: 4,
    not_found: 5,
    already_exists: 6,
    permission_denied: 7,
    resource_exhausted: 8,
    failed_precondition: 9,
    aborted: 10,
    out_of_range: 11,
    unimplemented: 12,
    internal: 13,
    unavailable: 14,
    data_loss: 15,
    unauthenticated: 16
  }

  # The JSON-RPC errors One Core answers by number, as a canonical code and a reason: JSON-RPC's own and MCP's.
  @jsonrpc %{
    -32700 => {:invalid_argument, "PARSE_ERROR"},
    -32600 => {:invalid_argument, "INVALID_REQUEST"},
    -32601 => {:unimplemented, "METHOD_NOT_FOUND"},
    -32602 => {:invalid_argument, "INVALID_PARAMS"},
    -32603 => {:internal, "INTERNAL_ERROR"},
    -32000 => {:unknown, nil},
    -32002 => {:not_found, "RESOURCE_NOT_FOUND"},
    -32020 => {:invalid_argument, "HEADER_MISMATCH"},
    -32022 => {:failed_precondition, "UNSUPPORTED_PROTOCOL_VERSION"}
  }

  # What One Core says of itself, which has no JSON-RPC number of its own: answered as `-32000` (JSON-RPC's server
  # error), with the canonical code and reason, which is what a client reads. Servers ask each other with these names
  # as the error of `{:error, code, why}` where it isn't a number.
  @reasons %{
    forwarding_loop: {:aborted, "FORWARDING_LOOP"},
    refused: {:failed_precondition, "REFUSED"},
    nobody: {:unauthenticated, "DEVICE_NOT_SIGNED_IN"},
    write_not_run: {:aborted, "WRITE_NOT_RUN"},
    not_found: {:not_found, "NOT_FOUND"},
    permission_denied: {:permission_denied, "PERMISSION_DENIED"}
  }

  defmodule Error do
    @moduledoc """
    What code raises to fail with a canonical code and a reason (`OneCore.Status`): what whoever asked is told is
    the message, as for `raise "..."`, with the status beside it, so a client knows whether asking again can help.
    """
    defexception [:message, code: :unknown, reason: nil, domain: "core", metadata: %{}, retry_delay: nil]
  end

  @doc "The number of the canonical code `code`, an atom (`:unavailable` is 14)."
  def code(code) when is_atom(code), do: Map.fetch!(@codes, code)

  @doc "The canonical code with the number `number`, an atom: `:unknown` for one that isn't."
  def name(number), do: Enum.find_value(@codes, :unknown, fn {code, n} -> n == number && code end)

  @doc """
  The status `code` (an atom) with `message`, and in `opts`: `reason` and `domain` (`core` where it says none) and
  `metadata`, as `ErrorInfo`; `retry_delay` in milliseconds, as `RetryInfo`; and `request_id`, as `RequestInfo`: the
  current trace's id where it says none.
  """
  def new(code, message, opts \\ []) do
    request = Keyword.get_lazy(opts, :request_id, &trace_id/0)

    details =
      Enum.reject(
        [
          opts[:reason] &&
            %{
              "@type" => "type.googleapis.com/google.rpc.ErrorInfo",
              "reason" => opts[:reason],
              "domain" => opts[:domain] || "core",
              "metadata" => Map.new(opts[:metadata] || %{}, fn {k, v} -> {to_string(k), to_string(v)} end)
            },
          opts[:retry_delay] &&
            %{"@type" => "type.googleapis.com/google.rpc.RetryInfo", "retryDelay" => "#{opts[:retry_delay] / 1000}s"},
          request && %{"@type" => "type.googleapis.com/google.rpc.RequestInfo", "requestId" => request}
        ],
        &(&1 in [nil, false])
      )

    %{"code" => code(code), "message" => message, "details" => details}
  end

  @doc """
  Raises `Error` saying `message`, with the code and `ErrorInfo` of `status`, a status `new/3` made, as what failed
  said it: `UNKNOWN` where it's `nil`.
  """
  def raise!(nil, message), do: raise(Error, message: message)

  def raise!(%{"code" => number, "details" => details}, message) do
    code = name(number)
    info = Enum.find(details, %{}, &(&1["@type"] == "type.googleapis.com/google.rpc.ErrorInfo"))
    raise Error, message: message, code: code, reason: info["reason"], domain: info["domain"] || "core", metadata: info["metadata"] || %{}
  end

  @doc "Whether `status`, one `put/2` remembered or `nil`, says a state what's asked of isn't in (`FAILED_PRECONDITION`)."
  def precondition?(%{"code" => number}), do: name(number) == :failed_precondition
  def precondition?(_status), do: false

  @doc "The status of what was raised, `Error`'s own; and of a call that took too long, `DEADLINE_EXCEEDED`. Else `nil`."
  def of(:error, %Error{} = error, message),
    do: new(error.code, message, reason: error.reason, domain: error.domain, metadata: error.metadata, retry_delay: error.retry_delay)

  def of(:exit, {%Error{} = error, raised}, message) when is_list(raised), do: of(:error, error, message)
  def of(:exit, {:timeout, _}, message), do: new(:deadline_exceeded, message, reason: "TIMEOUT")
  def of(:exit, {reason, {m, f, a}}, message) when is_atom(m) and is_atom(f) and is_list(a), do: of(:exit, reason, message)
  def of(_kind, _reason, _message), do: nil

  @doc """
  The status the JSON-RPC error `code` with `message` is, as its number says.
  """
  def jsonrpc(code, message) do
    {canonical, reason} = Map.get(@reasons, code) || Map.get(@jsonrpc, code, {:unknown, nil})
    new(canonical, message, reason: reason)
  end

  @doc """
  A JSON-RPC error object saying `why`, its `data` the status it is: the one what failed said (`put/2`, or `data` where it's
  one), else what `code` says, with whatever `data` says already. A call's answer and a task's `error` say it alike.
  """
  def error(code, why, data \\ %{})

  def error(code, why, %{"code" => _, "details" => _} = status),
    do: %{code: number(code), message: why, data: taken(why) || status}

  def error(code, why, data) do
    status = with nil <- taken(why), do: jsonrpc(code, why)
    %{code: number(code), message: why, data: Map.merge(status, data || %{})}
  end

  @doc "The number a JSON-RPC error of `code` is answered with: its own, or `-32000` for what One Core names (`@reasons`)."
  def number(code) when is_integer(code), do: code
  def number(code) when is_atom(code), do: -32000

  @doc """
  The name of what One Core said, as a server's JSON-RPC `error` says it in its `data`, or the error's own number
  where it says none of these: what a server asked another gives, to tell a call that wasn't run from one that was.
  """
  def named(%{"code" => number, "data" => %{"details" => details}}) when is_list(details) do
    reasons = for %{"reason" => reason} <- details, do: reason
    Enum.find_value(@reasons, number, fn {name, {_code, reason}} -> reason in reasons and name end)
  end

  def named(%{"code" => number}), do: number

  @doc """
  Remembers for this process that the error `why` it's failing with is `status`, so the answer it's rendered as says
  it (`taken/1`): what's raised is caught well inside what renders it, which hands on only why.
  """
  def put(_why, nil), do: :ok
  def put(why, status), do: Process.put(:"$one_status", {why, status})

  @doc "The status `put/2` remembered for the error `why`, and forgets it: `nil` where it remembered none for that why."
  def taken(why) do
    case Process.delete(:"$one_status") do
      {^why, status} -> status
      _ -> nil
    end
  end

  @doc """
  Says that `why`, what another call answered when it failed, is raised again by this process, and gives it. That
  failure was logged where it failed (`logged/4`), so what raises it, or an error that says it, isn't logged again:
  the call's trace has one line for it.
  """
  def passed(why) when is_binary(why) do
    Process.put(:"$one_passed", Enum.take([why | Process.get(:"$one_passed", [])], 8))
    why
  end

  @doc """
  Logs what was raised, an error with its stack, unless it says a failure `passed/1` said this process passes on,
  which is logged where it failed. `message` is what whoever asked is told of it.
  """
  def logged(kind, reason, stacktrace, message) do
    passed = Process.delete(:"$one_passed") || []
    unless Enum.any?(passed, &String.contains?(message, &1)), do: Logger.error(OneCore.Redact.format(kind, reason, stacktrace))
  end

  defp trace_id do
    case OpenTelemetry.Tracer.current_span_ctx() do
      :undefined -> nil
      span -> with(id when id != "00000000000000000000000000000000" <- OpenTelemetry.Span.hex_trace_id(span), do: id)
    end
  end
end
