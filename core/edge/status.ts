/**
 * An error as Google's AIP-193 has one, `google.rpc.Status` in its JSON form, as a server says it in a JSON-RPC error's
 * `data` (`OneCore.Status` in core/server, `core/ui/src/status.ts`). The edge reads what a server said, and says one
 * of its own, `ErrorInfo`'s domain being `edge`.
 */
export const Code = { INVALID_ARGUMENT: 3, NOT_FOUND: 5, PERMISSION_DENIED: 7, FAILED_PRECONDITION: 9, UNAVAILABLE: 14, UNAUTHENTICATED: 16 } as const;

export type Status = { code: number; message: string; details: { "@type": string; reason: string; domain: string; metadata: Record<string, string> }[] };

/** A JSON-RPC error, as a server answers one: only `data` is read here. */
export type RpcError = { code?: number; message?: string; data?: { code?: number; details?: { reason?: string }[] } };

/** The status `code` with `message` and `reason` (UPPER_SNAKE_CASE), as the edge says it. */
export const status = (code: number, reason: string, message: string): Status => ({
  code,
  message,
  details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason, domain: "edge", metadata: {} }],
});

/** Whether a JSON-RPC `error` is the status `code` with `reason` in its `data`. */
export const is = (error: RpcError | undefined, code: number, reason: string) =>
  error?.data?.code === code && !!error.data.details?.some((detail) => detail.reason === reason);

/** The error a server answers a device that's nobody's (`OneCore.User`). */
export const nobody = (error: RpcError | undefined) => is(error, Code.UNAUTHENTICATED, "DEVICE_NOT_SIGNED_IN");

const PHRASES: Record<number, string> = { 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed", 409: "Conflict", 413: "Content Too Large", 429: "Too Many Requests", 499: "Client Closed Request", 500: "Internal Server Error", 501: "Not Implemented", 502: "Bad Gateway", 503: "Service Unavailable", 504: "Gateway Timeout" };

/** An HTTP error as RFC 9457 Problem Details: `type` is `about:blank`, so `title` is the status's own phrase, `detail` says what went wrong, and `members` are the rest (`code`, an extension). */
export const problem = (status: number, detail: string, members: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ type: "about:blank", title: PHRASES[status], status, detail, ...members }), { status, headers: { "content-type": "application/problem+json", ...headers } });

/** The HTTP status of a canonical code, as `google/rpc/code.proto` maps them. */
export const http = (code: number | undefined) =>
  ({ 3: 400, 5: 404, 6: 409, 7: 403, 8: 429, 9: 400, 10: 409, 11: 400, 12: 501, 13: 500, 14: 503, 15: 500, 16: 401, 1: 499, 4: 504 })[code ?? 0] ?? 500;
