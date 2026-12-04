# What GitHub Sync relies on from GitHub, each with the doc that states it. Anything not here is GitHub's
# nondeterministic choice, and the app has to be right without it.
[
  %{
    id: "webhook-not-redelivered",
    says:
      "GitHub does not automatically redeliver failed deliveries. If your server is down or takes longer than 10 " <>
        "seconds to respond, the delivery fails.",
    doc: "https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries",
    rules_out: "nothing: a push may never be told to the webhook, so the hourly sync is what catches it up"
  },
  %{
    id: "app-events",
    says:
      "A GitHub App's webhook receives the events it subscribes to, which are chosen in its settings (Permissions & " <>
        "events), and only while its webhook is active.",
    doc: "https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/using-webhooks-with-github-apps",
    rules_out: "a push told to an app that doesn't subscribe to push"
  }
]
