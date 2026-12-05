// Shared Google API helpers for the Google apps (gmail, google-calendar, google-drive, google-docs, google-sheets,
// google-slides). Calls go through `env.FETCH` with `{ vault: "google-account", account }`, so the edge adds and
// refreshes the OAuth token without app code ever seeing it.
import { RefusedError, StatusError, type Env } from "one";

export const account = {
  type: "string",
  description: "Which account: its address, or a part of it only it has, as google-account_accounts lists them. The first if left out",
} as const;

export type QueryValue = string | number | boolean | readonly (string | number | boolean)[] | undefined | null;

export interface GoogleInit {
  readonly query?: Readonly<Record<string, QueryValue>>;
  readonly json?: unknown;
  readonly body?: BodyInit;
  readonly headers?: Readonly<Record<string, string>>;
  readonly missing?: string;
  readonly hint?: string;
}

/** A URL path segment, as Google's APIs take it (ids, ranges). */
export const segment = (part: string): string => encodeURIComponent(part);

/** A Google Drive/Docs/Sheets/Slides id from either the raw id or its `/d/<id>` URL. */
export function driveId(given: string, field: string, what: string): string {
  const trimmed = given.trim();
  if (!trimmed) throw new RefusedError(`Give ${field}: the ${what}'s id or address.`);
  return /\/d\/([a-zA-Z0-9_-]+)/.exec(trimmed)?.[1] ?? trimmed;
}

/** Google's own words for what went wrong, from a JSON error body. */
export function googleErrorMessage(body: string): string | null {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } | string; error_description?: unknown };
    if (typeof parsed.error === "object" && parsed.error !== null && typeof parsed.error.message === "string") {
      return parsed.error.message;
    }
    if (typeof parsed.error_description === "string") return parsed.error_description;
    if (typeof parsed.error === "string") return parsed.error;
  } catch {}
  return null;
}

/** Calls a Google API URL with the `google-account` Vault binding and maps Google's errors to `RefusedError` / `StatusError`. */
export async function googleFetch(
  env: Env<"FETCH">,
  service: string,
  acct: string | undefined,
  method: string,
  baseUrl: string,
  init: GoogleInit = {},
): Promise<Response> {
  const url = new URL(baseUrl);
  for (const [key, value] of Object.entries(init.query ?? {})) {
    if (Array.isArray(value)) {
      for (const v of value) if (v !== undefined && v !== null && v !== "") url.searchParams.append(key, String(v));
    } else if (value !== undefined && value !== null && value !== "") {
      url.searchParams.append(key, String(value));
    }
  }
  const headers: Record<string, string> = { ...init.headers };
  let body = init.body;
  if (init.json !== undefined) {
    headers["content-type"] ??= "application/json";
    body = JSON.stringify(init.json);
  }
  const response = await env
    .FETCH(url, {
      method,
      vault: "google-account",
      account: acct,
      headers: Object.keys(headers).length > 0 ? headers : undefined,
      body,
    })
    .catch((error: unknown) => {
      // The Vault says no account is signed in, in its own words: this app says it of Google.
      if (error instanceof StatusError && error.reason === "NOT_SIGNED_IN") {
        throw new StatusError({ code: "failed_precondition", reason: "GOOGLE_ACCOUNT_NOT_SIGNED_IN", message: "Sign in to a Google account first: google-account_sign_in gives the link." });
      }
      throw error;
    });
  if (response.ok) return response;

  const text = await response.text();
  const msg = googleErrorMessage(text) ?? `${response.status}`;
  const email = response.headers.get("one-vault-account") ?? acct;
  if (response.status === 401 || (response.status === 403 && /insufficient|scope/i.test(msg))) {
    throw new StatusError({
      code: "failed_precondition",
      reason: "GOOGLE_ACCOUNT_NEEDS_SIGN_IN",
      message: `${email ? `${email} needs` : "Google account needs"} signing in again, to let ${service} in: google-account_sign_in${email ? ` with account ${email}` : ""}.`,
    });
  }
  if (init.missing && (response.status === 404 || response.status === 410 || /invalid id value/i.test(msg))) {
    throw new RefusedError(init.missing);
  }
  if (init.missing && response.status === 403) {
    throw new RefusedError(
      `${email ? `${email} can't` : "Can't"} open it (${msg.replace(/\.$/, "")}): use the account it's shared with (google-account_accounts lists them), or ask its owner to share it.`,
    );
  }
  if (init.hint && response.status === 400) {
    throw new RefusedError(`${service}: ${msg.replace(/\.$/, "")}: ${init.hint}`);
  }
  // HTTP's client errors say what was asked is wrong or not allowed: nothing failed.
  if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
    throw new RefusedError(`${service}: ${msg}`);
  }
  throw new Error(`${service}: ${msg}`);
}

/** Calls a Google JSON API endpoint and returns the decoded body (or `undefined` on 204/empty). */
export async function googleJson<T>(
  env: Env<"FETCH">,
  service: string,
  acct: string | undefined,
  method: string,
  baseUrl: string,
  init: GoogleInit = {},
): Promise<T> {
  const response = await googleFetch(env, service, acct, method, baseUrl, init);
  if (response.status === 204) return undefined as T;
  const text = await response.text();
  return text ? (JSON.parse(text) as T) : (undefined as T);
}
