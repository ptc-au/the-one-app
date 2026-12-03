# What Google Account relies on from outside its own code, each with the doc that states it, beside the Vault's
# (`apps/vault/server/checks/assumptions.exs`), which has what a sign-in relies on of OAuth and of Google's refresh
# tokens. Anything not here is the environment's nondeterministic choice, and the code has to be right without it.
[
  %{
    id: "google-oauth-endpoints",
    says:
      "Google's authorization endpoint is https://accounts.google.com/o/oauth2/v2/auth and its token endpoint, where a " <>
        "code or a refresh token is swapped for tokens with the client's id and secret, is https://oauth2.googleapis.com/token.",
    doc: "https://developers.google.com/identity/protocols/oauth2/web-server#httpREST",
    rules_out:
      "the network's Google client's secret going to any other address: `GoogleAccount` sends it to those and no app " <>
        "or person names another"
  }
]
