defmodule OneCore.Call.Refused do
  @moduledoc """
  What a tool raises when what it was asked can't be done and nothing failed: what it was given is wrong in a way
  its inputs' schema can't say (`raise OneCore.Call.Refused, "Too long: 619 bytes, limit 280"`), or the device it
  needs is off, as a Mac that's asleep. Whoever asked is told the message, as for `raise "..."`, and the call's
  outcome is `refused`, as one refused for its inputs before it ran: not an error, as OpenTelemetry has a
  server's span for an RPC refused for its arguments. It's the refusal of what the tool's own caller gave it: what
  another app refuses of what this one asked of it is this one's fault, so it fails the call (`OneCore.Apps.Calls.tool/5`),
  as an HTTP client's span is an error for a 4xx its server answered. Where asking again can't help or what to do is known, it says so
  as an error does (`OneCore.Status.Error`): `raise OneCore.Call.Refused, message: "...", code: :failed_precondition,
  reason: "KEY_NOT_SET_UP"`.
  """
  defexception [:message, code: :unknown, reason: nil]
end
