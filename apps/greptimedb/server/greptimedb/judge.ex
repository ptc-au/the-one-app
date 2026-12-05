defmodule GreptimeDB.Judge do
  @moduledoc """
  Whether an alert rule's candidate is worth waking the network's maintainer for, as a decision model through AI Gateway
  (`decisions`) answers it, after code has dropped what's already firing. A rule finds candidates cheaply and broadly,
  and this keeps the noise out: a release's restarts, one person's device, an outside service's limit, what's already
  firing.

  A decision model reads one text and answers each yes/no question put to it as a probability, in one pass, and it
  doesn't weigh a run of history against an instruction: asked "worth sending?" with the history, Jev missed 7 of 17
  real incidents on PTC's day of 3 Dec. So the history is code (`repeat?/2`: a candidate that reads like an alert
  already firing is that alert), and the model is asked several narrow questions about the candidate alone, side
  questions as `dspy-side-questions` calls them (cmpnd-ai), each a clue the answer turns on. They're combined in
  `verdict/2`: a candidate is sent if a question about trouble that must never be missed says yes, or no question about
  noise does. Its questions and thresholds were set on 104 candidates of both networks' 3 Dec, 27 of them worth
  sending: every incident among them was sent once, with the noise that's left mostly what reads like no alert firing.

  A release (a server, the edge or a device taking a build, as the network's telemetry says) cuts calls and bursts
  errors for a few minutes, and that stops by itself. `GreptimeDB.Alerts` holds a candidate that began just after one
  until the release has settled and its value has stopped rising, so what's judged still shows after it, and knows
  whether it stopped (`release_of/3`). The model is asked only what kind of failure it is (`release_burst`), not to
  weigh dates, and that counts as noise only where code finds a release behind the candidate: one that goes on after
  a release, or began with none, is judged as any other.

  A judge that can't be asked (no AI Gateway key, a provider that's down) sends the candidate, saying so: an alert lost
  while the network is in trouble costs more than one sent that wasn't needed.
  """
  alias GreptimeDB.Alerts
  alias OneCore.Call

  @model "typesafe/jev-latest"

  # Trouble no candidate may hide: sent whatever else it says. `label` is how the verdict names it.
  @trouble [
    crash_loop:
      {"crash loop",
       "Did a server or device end or restart again and again without being asked and with no release to explain it?",
       "A crash loop", "Not a crash loop"},
    telemetry_database:
      {"telemetry database",
       "Is the network's telemetry database (GreptimeDB) failing, restarting or failing its elections?",
       "The telemetry database is in trouble", "It is not about the telemetry database"},
    backups:
      {"backups", "Is this about backups failing or not reporting?", "Backups are not working", "Not about backups"}
  ]

  # What a candidate is when it isn't worth sending. `release_burst`, `server_restart` and `release` count only for one that began just
  # after a release and has stopped rising (`GreptimeDB.Alerts.release_of/3`). `:release` never counts for a kind that has
  # lasted across two or more builds: that isn't what one release caused. `:server_restart` is told, in the candidate's text,
  # what each build and server restart was and when its value last rose, so a run of builds one after another is judged as
  # one burst, and a server that didn't come back, or a value that kept rising after every server was ready, isn't.
  @release_noise [:release_burst, :server_restart, :release]
  @noise [
    release_burst:
      {"a release's burst",
       "Is this a request that failed in transit: a call cut off, a connection closed, a response that was empty or couldn't be read, a timeout, or something that stopped while it ran a call? A server restarting or the edge being replaced does that for a few minutes, and it stops by itself. Not: a person's call failing in an app, a wrong answer, anything that keeps going, or data, backups or storage failing.",
       "A burst a release causes", "Not what a release causes"},
    server_restart:
      {"servers restarting for builds",
       "Is this a failure to reach a server (the edge answering 5xx such as 502, 503 or 530, a timeout, a call cut off) caused by the network's servers restarting for builds? Yes where the text shows servers restarted for builds around when it began or while it ran, every update that began restarting finished, and its value last rose no more than 5 minutes after the last server was ready. Builds taken one after another, each restarting a server, make one long burst. No where it is an error in code or data rather than a failure to reach a server, no server restarted, an update that began restarting did not finish, a server stopped and did not come back, its value kept rising long after every server was ready, or it is tens of thousands of failures.",
       "The servers were restarting for builds", "Not what restarting servers cause"},
    release:
      {"a build or release",
       "Does the candidate's own label and detail only note that a build, deploy or release happened? Not: something failing to build, deploy or start.",
       "It only notes a build, deploy or release", "It says something failed, or names none"},
    outside_limit:
      {"an outside service's limit", "Is this an outside service's quota or rate limit?", "An outside limit",
       "Not an outside limit"},
    own_setup:
      {"one person's own setup",
       "Is this about an app or feature on one person's own device being set up, signed out, or misconfigured?",
       "One person's own setup", "Not one person's setup"},
    test_calls:
      {"an agent's own test",
       "Did an agent's own testing, probing or comparing of the network make this error? Yes where the calls that logged it came from a client that is a test or check tool, not a coding assistant or app doing someone's work (a client named like a test, probe or answer-comparison tool), or the error is about test data (an address at example.com, a made-up name like nobody or alice). No where no callers are given and the error reads like a real failure.",
       "An agent's own test or dry run", "Not a test"},
    one_user:
      {"one user, device or call", "Is this limited to one named user, one device, or a single stray call?",
       "Limited to one user, device or call", "Not limited to one"}
  ]

  # How much two texts share, as the share of all their words, from which one reads like the other.
  @repeat 0.2

  @doc "The model asked where the network's settings name none."
  def model, do: @model

  @doc """
  The verdict on `candidate` given `context` (what's `firing`) and `settings` (`model`, nil for the default): `%{"send", "kind", "reason", "answers", "model"}`, where `answers` is each question's probability.
  """
  def ask(%Call{} = call, candidate, context, settings) do
    model = settings["model"] || @model

    if firing = repeat?(candidate, context["firing"]) do
      %{
        "send" => false,
        "kind" => firing["kind"] || firing["rule"],
        "reason" => "Reads like #{firing["rule"]} (#{labels(firing)}), already firing",
        "answers" => nil,
        "model" => nil
      }
    else
      request = %{
        "model" => model,
        "input" => text(candidate),
        "questions" => questions()
      }

      answers =
        for {name, %{"noul" => probability}} <- Call.tool(call, "ai-gateway", "decisions", request)["answers"],
            into: %{},
            do: {name, probability}

      verdict(candidate, answers, context) |> Map.merge(%{"answers" => answers, "model" => model})
    end
  rescue
    error -> unjudged(model_of(settings), Exception.message(error))
  catch
    :exit, why -> unjudged(model_of(settings), inspect(why))
  end

  @doc """
  The alert in `firing` that `candidate` reads like (a different row, or the same rule's row would be the same alert),
  or nil: the words of their labels and details overlap by `@repeat` or more.
  """
  def repeat?(candidate, firing) do
    words = words(candidate)

    Enum.find(firing || [], fn alert ->
      not (alert["rule"] == candidate["rule"] and alert["labels"] == candidate["labels"]) and
        jaccard(words, words(alert)) >= @repeat
    end)
  end

  @doc """
  Whether to send `candidate`, given the probability the model gave each question and `context` (`"releases"`, when the
  network took a build, in seconds, and `"now"`): `%{"send", "kind", "reason"}`.
  """
  def verdict(candidate, answers, context) do
    release = release_of(candidate, context)
    one_build? = builds_since(candidate, context) < 2
    trouble = Enum.find(@trouble, fn {name, _} -> (answers["#{name}"] || 0) >= 0.5 end)

    noise =
      Enum.find(@noise, fn {name, _} ->
        (answers["#{name}"] || 0) >= 0.5 and
          (name not in @release_noise or (release != nil and (name != :release or one_build?)))
      end)

    case {trouble, noise} do
      {{name, {label, _, _, _}}, _} ->
        %{"send" => true, "kind" => label, "reason" => "A #{label} (#{percent(answers["#{name}"])})"}

      {nil, {name, {label, _, _, _}}} ->
        %{
          "send" => false,
          "kind" => label,
          "reason" => "Noise: #{label} (#{percent(answers["#{name}"])})#{after_release(name)}"
        }

      {nil, nil} ->
        %{"send" => true, "kind" => candidate["rule"], "reason" => "Nothing marks it as noise"}
    end
  end

  defp questions do
    for {name, {_, instructions, true_, false_}} <- @trouble ++ @noise, into: %{} do
      {"#{name}",
       %{"type" => "noul", "instructions" => instructions, "criteria" => %{"true" => true_, "false" => false_}}}
    end
  end

  # When the build was taken that `candidate` began just after and has stopped rising since, or nil.
  defp release_of(candidate, %{"releases" => releases, "now" => now}),
    do: Alerts.release_of(candidate, releases, now)

  defp release_of(_candidate, _context), do: nil

  # How many builds the network took from when `candidate` began until now.
  defp builds_since(candidate, %{"releases" => releases, "now" => now}),
    do: Enum.count(releases, &(&1 >= candidate["since"] and &1 <= now))

  defp builds_since(_candidate, _context), do: 0

  defp after_release(name) when name in @release_noise,
    do: ": it began within minutes of a build being taken, and has stopped rising"

  defp after_release(_name), do: ""

  defp text(candidate) do
    String.trim("""
    A candidate alert from a One App network's telemetry, found by a rule.
    Rule: #{candidate["rule"]}. #{candidate["description"]}
    This candidate: #{labels(candidate)}; value #{candidate["value"]}#{if candidate["detail"] not in [nil, ""], do: "; detail: #{candidate["detail"]}"}#{callers(candidate)}#{took(candidate)}
    """)
  end

  defp callers(%{"callers" => [_ | _] = callers}),
    do:
      "\nThe calls that logged it came from: " <>
        Enum.map_join(callers, "; ", &"client #{&1["client"]} on host #{&1["host"]} (#{&1["calls"]} calls)")

  defp callers(_candidate), do: ""

  # What the network's servers did about builds around a candidate (`Rules.took/2`), one line each. Nothing where that is
  # unknown (`nil`).
  defp took(%{"took" => took}) when is_list(took),
    do:
      "\nWhat the network's servers did about builds, from 30 minutes before it began until now:" <>
        Enum.map_join(took, &"\n- #{&1}")

  defp took(_candidate), do: ""

  defp labels(alert), do: Enum.map_join(alert["labels"] || %{}, "; ", fn {k, v} -> "#{k}: #{v}" end)

  defp words(alert) do
    "#{alert["labels"] |> Kernel.||(%{}) |> Map.values() |> Enum.join(" ")} #{alert["detail"]}"
    |> String.downcase()
    |> then(&Regex.scan(~r/[a-z][a-z0-9_?.:]{2,}/, &1))
    |> List.flatten()
    |> MapSet.new()
  end

  defp jaccard(a, b), do: MapSet.size(MapSet.intersection(a, b)) / max(1, MapSet.size(MapSet.union(a, b)))

  defp percent(probability), do: "#{round(probability * 100)}%"

  defp model_of(settings), do: settings["model"] || @model

  defp unjudged(model, why) do
    %{
      "send" => true,
      "kind" => nil,
      "reason" => "Sent unjudged: #{model} couldn't be asked (#{String.slice(why, 0, 200)})",
      "answers" => nil,
      "model" => model
    }
  end
end
