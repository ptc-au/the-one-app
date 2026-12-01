// What kind of error a call ended with, as Google's AIP-193 has one: `google.rpc.Status` in its JSON form, which a
// server says in a JSON-RPC error's `data` and in a tool error's `_meta.error` (`OneCore.Status` in core/server, and
// `core/client/src/status.rs`).

/** The 17 canonical codes, `google/rpc/code.proto`. */
export const Code = {
  OK: 0,
  CANCELLED: 1,
  UNKNOWN: 2,
  INVALID_ARGUMENT: 3,
  DEADLINE_EXCEEDED: 4,
  NOT_FOUND: 5,
  ALREADY_EXISTS: 6,
  PERMISSION_DENIED: 7,
  RESOURCE_EXHAUSTED: 8,
  FAILED_PRECONDITION: 9,
  ABORTED: 10,
  OUT_OF_RANGE: 11,
  UNIMPLEMENTED: 12,
  INTERNAL: 13,
  UNAVAILABLE: 14,
  DATA_LOSS: 15,
  UNAUTHENTICATED: 16,
} as const

/** `google.rpc.ErrorInfo`: what went wrong (`reason`, UPPER_SNAKE_CASE) in the `domain` that says it, an app or `core`. */
export type ErrorInfo = { "@type": "type.googleapis.com/google.rpc.ErrorInfo"; reason: string; domain: string; metadata?: Record<string, string> }
/** `google.rpc.RetryInfo`: when to ask again, as a protobuf Duration says it in JSON (`"1.5s"`). */
export type RetryInfo = { "@type": "type.googleapis.com/google.rpc.RetryInfo"; retryDelay: string }
/** `google.rpc.RequestInfo`: the call's trace id, which Telemetry finds it by. */
export type RequestInfo = { "@type": "type.googleapis.com/google.rpc.RequestInfo"; requestId: string }

/** `google.rpc.Status`. */
export type RpcStatus = { code: number; message: string; details?: (ErrorInfo | RetryInfo | RequestInfo | { "@type": string })[] }

const detail = <T>(status: RpcStatus | undefined, type: string) => status?.details?.find((one) => one["@type"] === `type.googleapis.com/google.rpc.${type}`) as T | undefined

/** What went wrong, `ErrorInfo`'s `reason`, if it says. */
export const reason = (status?: RpcStatus) => detail<ErrorInfo>(status, "ErrorInfo")?.reason

/** The call's trace id, `RequestInfo`'s `requestId`, if it says. */
export const requestId = (status?: RpcStatus) => detail<RequestInfo>(status, "RequestInfo")?.requestId

/** When to ask again, in milliseconds, `RetryInfo`'s `retryDelay`, if it says. */
export function retryDelay(status?: RpcStatus): number | undefined {
  const delay = detail<RetryInfo>(status, "RetryInfo")?.retryDelay
  const seconds = delay === undefined ? NaN : Number.parseFloat(delay)
  return Number.isFinite(seconds) ? seconds * 1000 : undefined
}

/** A status that's a status, as a server says it, or `undefined`. */
export const asStatus = (said: unknown): RpcStatus | undefined =>
  typeof said === "object" && said !== null && typeof (said as RpcStatus).code === "number" && typeof (said as RpcStatus).message === "string" ? (said as RpcStatus) : undefined
