# What the Vault's items, requests, handles, versions and sign-ins rely on from outside their own code, each with the
# doc that states it, beside the database's (`apps/database/server/checks/assumptions.exs`) and the bucket's
# (`core/server/checks/assumptions.exs`). Its checks keep to these and nothing more; anything not here is the
# environment's nondeterministic choice, and the code has to be right without it.
[
  %{
    id: "oauth-refresh-rotation",
    says:
      "A service MAY give a new refresh token with each renewal, and then the client MUST discard the old one; one that " <>
        "rotates them invalidates the old, and one sent an invalidated one again revokes the active refresh token too.",
    doc: "https://www.rfc-editor.org/rfc/rfc6749#section-6, https://www.rfc-editor.org/rfc/rfc9700#section-4.14.2",
    rules_out:
      "nothing: Google's sample renewal gives no new refresh token " <>
        "(https://developers.google.com/identity/protocols/oauth2/web-server#offline), but no doc says it never will, so " <>
        "the checks' service rotates every one, and a token sent twice ends the sign-in"
  },
  %{
    id: "oauth-code-once",
    says:
      "The client MUST NOT use an authorization code more than once; one used again is refused, and the service SHOULD " <>
        "revoke the tokens it gave for it.",
    doc: "https://www.rfc-editor.org/rfc/rfc6749#section-4.1.2",
    rules_out: "a second callback with the same code getting tokens; not one that ends the first's tokens"
  },
  %{
    id: "oauth-invalid-grant",
    says:
      "`invalid_grant`: the grant (an authorization code) or refresh token is invalid, expired, revoked, doesn't match " <>
        "the redirection URI or was issued to another client.",
    doc: "https://www.rfc-editor.org/rfc/rfc6749#section-5.2",
    rules_out: "nothing about why: a refresh token another server spent and one its person revoked answer the same"
  },
  %{
    id: "google-refresh-expiration",
    says:
      "A Google refresh token stops working when its person revokes access, it's unused for six months, they change " <>
        "their password (with Gmail scopes), or the account has more than 100 live ones for the client, the oldest " <>
        "ending without warning; and as a client in testing's do after 7 days.",
    doc: "https://developers.google.com/identity/protocols/oauth2#expiration",
    rules_out: "nothing: `invalid_grant` may come at any renewal, and only signing in again helps"
  },
  %{
    id: "token-answer-lost",
    says: "Nothing: no doc says a token request whose answer was lost wasn't done.",
    doc: "https://www.rfc-editor.org/rfc/rfc6749#section-5.1 (the answer is the only place the tokens are given)",
    rules_out: "nothing: a code or a refresh token sent and unanswered may be spent, and the tokens it gave lost"
  },
  %{
    id: "database-transaction",
    says:
      "A transaction's function runs against the database as it is, and what it wrote is kept whole or not at all; " <>
        "where its write's answer is lost, its caller is told it's taking longer, never that it failed.",
    doc: "apps/database/server/database.ex (`Database.transaction/4`), checked by apps/database/server/checks/lease.exs",
    rules_out:
      "a request's row written in part; not two servers running one function at once (of two that think they hold " <>
        "the lease, one writes) nor its running again, so a transaction's function does nothing outside the database"
  },
  %{
    id: "database-timer",
    says:
      "A timer set in a transaction is kept with what that transaction wrote, and while the database has a timer an " <>
        "alarm no later than the first one fires it, at least once, within a minute of when it's due.",
    doc: "apps/database/server/database/timers.ex (`Database.Timers`), checked by apps/database/server/checks/timers.exs",
    rules_out: "a timer set with a row and never fired; not a timer set in a transaction of its own, after the row's"
  },
  %{
    id: "conditional-writes",
    says: "An item's record is changed by a conditional write of the bucket, so of two changes from one version, one is kept and the other made again on it.",
    doc: "core/server/checks/assumptions.exs (`conditional-writes`, `r2-conditional-put`)",
    rules_out: "a change to an item lost under another's; not anything kept in the database beside it"
  },
  %{
    id: "clocks",
    says: "A server's clock may be set or slewed at any time, and two servers' clocks may differ by any amount.",
    doc: "core/server/checks/assumptions.exs (`clocks`)",
    rules_out: "nothing: a renewal's claim running out, or a request's week, only paces who may go on and when"
  }
]
