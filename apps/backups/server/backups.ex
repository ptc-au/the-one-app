defmodule Backups do
  @moduledoc """
  Backups: copies of the whole bucket, every user's and group's blobs as they are, to the network's own S3-compatible
  storage, whose bucket and keys are in its servers' environment (`Backups.Destination.open/0`). A blob that's encrypted in the bucket is encrypted in a backup too. Whoever can
  reach the storage restores, with `one restore` and no network running (`apps/backups/client/native/src/lib.rs`,
  which says what a destination holds).

  What's kept here, in the app's database for the network, is which of the storage's objects holds what, so a blob
  that's there already isn't sent again, and which backups hold each object, so pruning removes what none kept holds
  (`Backups.Run`).
  """
  @behaviour OneCore.App
  alias Backups.Run
  alias OneCore.{Call, Service}
  require Logger

  @schema [
    """
    create table destinations (id text primary key, name text not null, kind text not null, machine text, folder text,
      endpoint text, bucket text, region text, item text, recipient text not null, whose text not null,
      added integer not null)
    """,
    """
    create table backups (destination text not null, name text not null, at integer not null, took integer not null,
      blobs integer not null, bytes integer not null, sent integer not null, sent_bytes integer not null,
      stored integer not null, digest text not null, listed blob not null, primary key (destination, name))
    """,
    """
    create table objects (destination text not null, object text not null, sha256 text not null, stored integer not null,
      digest text not null, primary key (destination, object))
    """,
    "create index objects_by_content on objects (destination, sha256)",
    "create table problems (destination text primary key, at integer not null, kind text not null, text text not null)",
    "create table settings (name text primary key, value text not null)",
    "alter table destinations drop column whose",
    "alter table destinations drop column recipient",
    "create table runs (destination text primary key, server text not null, at integer not null, beat integer not null)",
    # The blobs read for the backup under way, kept as they're sent, so one cut short reads none of them again.
    """
    create table listed (destination text not null, key text not null, tag text not null, object text not null,
      size integer not null, sha256 text not null, primary key (destination, key))
    """,
    # When the network's owners were told a destination couldn't be backed up, until it is again.
    "create table told (destination text primary key, at integer not null)",
    # How many times the backup under way has said so, and how many each server saw last, when by its own clock.
    "alter table runs add column beats integer not null default 0",
    "create table watched (destination text not null, server text not null, boot text not null, beats integer not null, at integer not null, primary key (destination, server))",
    # A backup's list of blobs is read back from its destination, where it's kept as it was sent, by its digest
    # (`Backups.Run`): here, every backup kept held all of it, 11 MB a backup, which made this database 364 MB.
    "alter table backups drop column listed",
    # Backups goes only to the network's own storage: a destination a person added, and what's kept of it, goes.
    "delete from backups where destination in (select id from destinations where kind != 'network')",
    "delete from objects where destination in (select id from destinations where kind != 'network')",
    "delete from problems where destination in (select id from destinations where kind != 'network')",
    "delete from runs where destination in (select id from destinations where kind != 'network')",
    "delete from listed where destination in (select id from destinations where kind != 'network')",
    "delete from told where destination in (select id from destinations where kind != 'network')",
    "delete from watched where destination in (select id from destinations where kind != 'network')",
    "delete from destinations where kind != 'network'",
    "alter table destinations drop column kind",
    "alter table destinations drop column machine",
    "alter table destinations drop column folder",
    "alter table destinations drop column endpoint",
    "alter table destinations drop column bucket",
    "alter table destinations drop column region",
    "alter table destinations drop column item",
    # An object is sent as the blob is, so its digest is its sha256: no second one is kept.
    "alter table objects drop column digest",
    # Which run of its server the backup under way began in (`Backups.Run.boot/0`).
    "alter table runs add column boot text",
    # How far the backup under way has listed the bucket in each pass, a page a row, by the page's last key, with the
    # part of its list the page made (kept in the bucket, `Bucket.cache/1`), and how many blobs it had listed and sent
    # then, so one cut short is carried on from there.
    """
    create table walked (destination text not null, pass text not null, last text not null, part text,
      listed integer not null, sent integer not null, sent_bytes integer not null, began integer not null,
      primary key (destination, pass, last))
    """,
    # The process the backup under way runs in, on its server (`Backups.Run.here/0`).
    "alter table runs add column process text",
    # The objects a check of a destination's newest backup has read back so far, each with its size and digest, so a
    # check cut short is carried on from there.
    """
    create table checked (destination text not null, backup text not null, object text not null, bytes integer not null,
      digest text, began integer not null, primary key (destination, object))
    """,
    # Backups goes to one bucket, so nothing it keeps is keyed by where: each table is made again without that column,
    # and those that held a row for each place hold one row, `id` 1.
    """
    create table backups_ (name text primary key, at integer not null, took integer not null, blobs integer not null,
      bytes integer not null, sent integer not null, sent_bytes integer not null, stored integer not null,
      digest text not null)
    """,
    "insert into backups_ select name, at, took, blobs, bytes, sent, sent_bytes, stored, digest from backups",
    "drop table backups",
    "alter table backups_ rename to backups",
    "create table objects_ (object text primary key, sha256 text not null, stored integer not null)",
    "insert into objects_ select object, sha256, stored from objects",
    "drop table objects",
    "alter table objects_ rename to objects",
    "create index objects_by_content on objects (sha256)",
    "create table problem (id integer primary key check (id = 1), at integer not null, kind text not null, text text not null)",
    "insert into problem select 1, at, kind, text from problems",
    "drop table problems",
    "create table run (id integer primary key check (id = 1), server text not null, at integer not null, beat integer not null, beats integer not null default 0, boot text, process text)",
    "insert into run select 1, server, at, beat, beats, boot, process from runs",
    "drop table runs",
    "create table told_ (id integer primary key check (id = 1), at integer not null)",
    "insert into told_ select 1, at from told",
    "drop table told",
    "alter table told_ rename to told",
    "create table listed_ (key text primary key, tag text not null, object text not null, size integer not null, sha256 text not null)",
    "insert into listed_ select key, tag, object, size, sha256 from listed",
    "drop table listed",
    "alter table listed_ rename to listed",
    "create table watched_ (server text primary key, boot text not null, beats integer not null, at integer not null)",
    "insert into watched_ select server, boot, beats, at from watched",
    "drop table watched",
    "alter table watched_ rename to watched",
    """
    create table walked_ (pass text not null, last text not null, part text, listed integer not null, sent integer not null,
      sent_bytes integer not null, began integer not null, primary key (pass, last))
    """,
    "insert into walked_ select pass, last, part, listed, sent, sent_bytes, began from walked",
    "drop table walked",
    "alter table walked_ rename to walked",
    """
    create table checked_ (backup text not null, object text primary key, bytes integer not null, digest text,
      began integer not null)
    """,
    "insert into checked_ select backup, object, bytes, digest, began from checked",
    "drop table checked",
    "alter table checked_ rename to checked",
    # When the network's storage was first there, which the row of its place had as `added`.
    "insert or ignore into settings (name, value) select 'added', cast(added as text) from destinations",
    "drop table destinations",
    # Whether the backup under way has made its list, so one cut short after it is only pruned (`Backups.Run`).
    "alter table run add column made integer not null default 0",
    # Which backups hold each of the storage's objects, as runs of backups in a row, from when the first began to when
    # the last did, `last` null while the newest holds it, so pruning reads no backup's list (`Backups.Run.hold/3`).
    "create table held (object text not null, first integer not null, last integer)",
    "create index held_by_object on held (object)",
    "create index backups_by_at on backups (at)"
  ]

  # How often each schedule backs up, in seconds.
  @schedules %{"hour" => 3600, "day" => 86_400, "week" => 7 * 86_400, "never" => nil}

  # How long past its schedule a destination's last backup may be before it needs someone, in milliseconds: as Time
  # Machine says it couldn't complete the backup after a missed day.
  @overdue 86_400_000

  # How long backups must have kept failing, from the first failure, before it needs someone, in milliseconds. A
  # failed backup is tried again every minute (`Backups.Run`), and a server's restart or a slow hook fails one for a
  # minute or two, so one that the next try mends is told to no one.
  @failing 600_000

  @retention "Every backup is kept for a day, then one a day for a week, one a week for a month and one a month for a year."

  @impl true
  def icon, do: "client/icon.svg"

  # Its data is the network's backups: one schedule and one set of places for everyone.
  @impl true
  def own, do: :network

  @impl true
  def requires do
    %{
      "core" => ">= 0.48.76",
      "database" => "to keep where and when you back up",
      "notifications" => "to tell you when a backup couldn't be made"
    }
  end

  @impl true
  def environment do
    %{
      "BACKUPS_BUCKET" => "to back up to the network's own bucket",
      "BACKUPS_ACCESS_KEY_ID" => "to back up to the network's own bucket",
      "BACKUPS_SECRET_ACCESS_KEY" => "to back up to the network's own bucket"
    }
  end

  # Backups is a section of Settings, for the network's owners, who alone see and change them.
  @impl true
  def settings,
    do: [%{in: "settings", name: "Backups", component: "backups", icon: "client/icon.svg", group: "system", order: 1, badge: "badge", owner: true}]

  @impl true
  def jobs, do: [%{tool: "due", every: 3600}]

  @impl true
  def offers do
    [
      %{
        name: "changing",
        kind: :collect,
        description:
          "What of the bucket an app may be changing as a backup reads it, a blob at a time, as soft-delete erases " <>
            "what was deleted: key prefixes, each ending in `/`. A backup leaves out every prefix named as it begins " <>
            "or as it ends, so it never holds part of one."
      }
    ]
  end

  @impl true
  def tools do
    backup = %{
      type: "object",
      properties: %{
        name: %{type: "string", description: "What restore's backup takes"},
        at: %{type: "integer", description: "When it began, in milliseconds since 1970"},
        took: %{type: "integer", description: "In milliseconds"},
        blobs: %{type: "integer"},
        bytes: %{type: "integer"},
        sent: %{type: "integer", description: "How many objects it sent, new"},
        sent_bytes: %{type: "integer"}
      },
      required: ~w(name at took blobs bytes sent sent_bytes)
    }

    # A backup just made, how many older ones went by the rule of what's kept, and how many objects that no backup
    # holds were removed, from a backup that was cut short.
    made = %{
      backup
      | properties: Map.merge(backup.properties, %{gone: %{type: "integer"}, orphans: %{type: "integer"}}),
        required: ["gone", "orphans" | backup.required]
    }

    [
      %{
        name: "status",
        read_only: true,
        description:
          "How backups stand: when the last finished, how big they are, how long it took, the backups and what's wrong if anything is; how often they're made; and which are kept",
        inputs: %{type: "object", properties: %{}},
        outputs: %{
          type: "object",
          properties: %{
            every: %{type: "string", enum: ["hour", "day", "week", "never"], description: "How often backups are made"},
            retention: %{type: "string", description: "Which backups are kept"},
            where: %{type: "string", description: "Its storage and bucket"},
            size: %{type: "integer", description: "How much it holds, in bytes"},
            last: %{anyOf: [backup, %{type: "null"}], description: "The newest backup"},
            backups: %{type: "array", items: backup, description: "Newest first"},
            overdue: %{type: "boolean", description: "No backup has finished within its schedule and a day"},
            state: %{
              type: "string",
              enum: ~w(never backing_up backed_up failed changed interrupted),
              description:
                "never backed up; backing up now; backed up; the last backup failed; what's there was changed since it was sent; or the last backup was cut short, as by its server restarting"
            },
            running: %{
              type: ["object", "null"],
              description: "The backup under way, or the one cut short: when it began, and the machine running it",
              properties: %{at: %{type: "integer"}, machine: %{type: ["string", "null"]}}
            },
            problem: %{
              type: ["object", "null"],
              description: "What's wrong, if anything: for a backup that failed, when it first failed, as each try fails the same way",
              properties: %{at: %{type: "integer"}, kind: %{type: "string", enum: ["backup", "check"]}, text: %{type: "string"}}
            }
          },
          required: ~w(every retention where size last backups overdue state running problem)
        }
      },
      %{
        name: "badge",
        read_only: true,
        description:
          "1 when backups need you, the red count on Backups in Settings: backups have kept failing for 10 minutes, or none finished within its schedule and a day",
        inputs: %{type: "object", properties: %{}},
        outputs: %{type: "object", properties: %{count: %{type: "integer"}}, required: ["count"]}
      },
      %{
        name: "now",
        changes: ["status", "badge"],
        task_support: :optional,
        description:
          "Backs up now, and answers when it's done with what was sent. A backup that's under way already isn't made again: it's said under `running`, with its progress",
        inputs: %{type: "object", properties: %{}},
        outputs: %{
          type: "object",
          properties: %{
            backup: %{anyOf: [made, %{type: "null"}], description: "The backup made, or null where one is under way"},
            running: %{
              type: ["object", "null"],
              description: "The backup under way, begun before this call, which carries on",
              properties: %{
                at: %{type: "integer", description: "When it began"},
                machine: %{type: ["string", "null"], description: "The machine running it"},
                blobs: %{type: "integer", description: "How many blobs it has listed so far"}
              },
              required: ~w(at machine blobs)
            }
          },
          required: ["backup", "running"]
        }
      },
      %{
        name: "schedule",
        changes: ["status", "badge"],
        description: "Sets how often backups are made: every hour, day or week, or never but when asked",
        inputs: %{
          type: "object",
          properties: %{every: %{type: "string", enum: ["hour", "day", "week", "never"]}},
          required: ["every"]
        },
        outputs: %{type: "object", properties: %{every: %{type: "string"}}, required: ["every"]}
      },
      %{
        name: "check",
        changes: ["status", "badge"],
        task_support: :optional,
        description: "Reads the newest backup back whole and compares every object with what was sent",
        inputs: %{type: "object", properties: %{}},
        outputs: %{
          type: "object",
          description: "A backup that isn't as it was sent fails the call",
          properties: %{
            backup: %{type: ["string", "null"], description: "The backup read back, or null where there's none yet"},
            objects: %{type: "integer"},
            bytes: %{type: "integer"},
            took: %{type: "integer", description: "In milliseconds"}
          },
          required: ["backup"]
        }
      },
      %{
        name: "restore",
        changes: [],
        ui: "client/forms.html",
        runtime_version: 9,
        task_support: :optional,
        description:
          "Brings back what a backup holds under `blobs` that's gone from the network, such as one person's or one app's data, or a file. It changes nothing that's there",
        inputs: %{
          type: "object",
          properties: %{
            backup: %{type: "string", description: "Which backup, as `status` lists them. The newest if left out"},
            blobs: %{
              type: "string",
              description:
                "What to bring back, by how its blobs' names start: users/alice/ for a person, users/alice/own/notes/ for what one app keeps for them, or one blob's whole name"
            }
          },
          required: ["blobs"]
        },
        outputs: %{
          type: "object",
          properties: %{
            backup: %{type: "string", description: "The backup it came from"},
            restored: %{type: "array", items: %{type: "string"}, description: "The blobs brought back"},
            bytes: %{type: "integer", description: "How much was brought back"},
            there: %{type: "integer", description: "How many were there already, unchanged"},
            took: %{type: "integer", description: "In milliseconds"}
          },
          required: ["backup", "restored", "bytes", "there", "took"]
        }
      },
      %{
        name: "due",
        changes: ["status", "badge"],
        description:
          "Backs up if its time has come, carries on a backup cut short, and tries again one that failed. The clock calls it every hour, and every minute while a backup is under way or has failed",
        inputs: %{type: "object", properties: %{}},
        outputs: %{
          type: "object",
          properties: %{
            backup: %{anyOf: [made, %{type: "null"}], description: "The backup made, or null where none was due, or it failed or is under way"},
            failed: %{type: "boolean", description: "It couldn't back up, which status says why"},
            running: %{type: "boolean", description: "A backup is under way already"}
          },
          required: ["backup", "failed", "running"]
        }
      }
    ]
  end

  @impl true
  def call("due", _inputs, call) do
    if call.actor, do: owner!(call)

    {standing, every} = transaction(call, &{standing(&1), setting(&1, "every")})
    seconds = @schedules[every]

    # One with a backup under way or cut short is asked too, whatever the schedule: one under way says so, and one
    # cut short carries on. So is one that failed, as one that's due: its timer, which a backup sets as it begins,
    # tries it again every minute until it's made. The clock calls every hour on the hour, and a backup that took a
    # while finished after it.
    made =
      if standing.run != nil or standing.state == "failed" or
           (seconds && System.os_time(:millisecond) - (standing.last || 0) >= seconds * 1000 - 600_000),
         do: Run.now(call)

    # Its timer goes once no backup is under way or to be tried again (`Backups.Run`).
    settled = transaction(call, &standing/1)

    if settled.run == nil and settled.state != "failed",
      do: Call.app(call, "database").timer(call, "due", %{}, nil)

    stand(call)

    %{
      backup: if(is_map(made), do: made),
      failed: match?({:failed, _why}, made),
      running: made == :running
    }
  end

  # Settings asks for whoever opens it: the count is for the network's owners, who alone see Backups.
  def call("badge", _inputs, call) do
    count =
      if Call.owns?(%{call | subject: "network"}) and transaction(call, &standing/1).needs,
        do: 1,
        else: 0

    %{count: count}
  end

  def call(tool, inputs, call) do
    owner!(call)
    owned(tool, inputs, call)
  end

  # How backups stand: when the last was made (when the storage was first there, if never), how often they're to be,
  # the state, the problem, whether it's overdue, the backup under way, and whether it needs someone: the same rule
  # the page and the badge use.
  defp standing(db) do
    every = @schedules[setting(db, "every")]
    now = System.os_time(:millisecond)
    [%{"at" => last}] = query(db, "select max(at) as at from backups")
    sizes = query(db, "select blobs, bytes from backups order by at desc limit 2")
    problem = List.first(query(db, "select at, kind, text from problem"))
    run = List.first(query(db, "select * from run"))
    added = List.first(query(db, "select value from settings where name = 'added'"))
    since = last || (added && String.to_integer(added["value"]))
    overdue = every != nil and since != nil and now - since > every * 1000 + @overdue
    state = state(run, problem, last, now)

    %{
      last: last,
      sizes: sizes,
      since: since,
      every: every || 0,
      overdue: overdue,
      state: state,
      problem: problem,
      run: run,
      needs: needs?(state, overdue, problem, now),
      told: with(%{} = told <- List.first(query(db, "select at from told")), do: told["at"])
    }
  end

  # Whether backups need someone, used by both `badge` and the page: they've kept failing for `@failing` (the problem
  # is kept while a try is under way, so the count doesn't go out for each try), changed since they were sent, or
  # overdue while not backing up now.
  defp needs?(state, overdue, problem, now) do
    lasting = match?(%{"kind" => "backup", "at" => at} when now - at >= @failing, problem)
    state == "changed" or lasting or (overdue and state != "backing_up")
  end

  # Says how backups stand: in a record of its telemetry (`OneCore.Otlp`), and where a person hears of it, to the
  # network's owner, told once when it starts to need them, and again only after it's backed up.
  defp stand(call) do
    standing = transaction(call, &standing/1)

    # How much the newest backup holds, and the one before it: a backup that holds far less than the one before
    # (the alert rule "backup holds far less") is a backup that left out what a person made.
    [newest, before] = Enum.take(standing.sizes ++ [nil, nil], 2)

    attributes =
      Map.reject(
        %{
          "one.backup.blobs" => newest && newest["blobs"],
          "one.backup.bytes" => newest && newest["bytes"],
          "one.backup.blobs_before" => before && before["blobs"],
          "one.backup.bytes_before" => before && before["bytes"],
          "one.backup.last" => standing.since,
          "one.backup.every" => standing.every,
          "one.outcome" => if(standing.needs, do: "failed", else: "ok"),
          "one.problem" => standing.problem && standing.problem["text"]
        },
        fn {_name, value} -> value in [nil, false] end
      )

    Logger.info("one.backup", record?: true, attributes: Map.put(attributes, "event.name", "one.backup"))

    cond do
      standing.needs and standing.told == nil ->
        tell(call, standing)
        transaction(call, &query(&1, "insert or replace into told (id, at) values (1, ?)", [System.os_time(:millisecond)]))

      not standing.needs and standing.told != nil ->
        transaction(call, &query(&1, "delete from told"))

      true ->
        :ok
    end
  end

  # Tells the network's owner that it couldn't be backed up, as Time Machine does: its first owner, whom the network
  # keeps, since a call the clock makes as nobody can't list who else owns it.
  defp tell(call, standing) do
    when_last =
      case standing.last do
        nil -> "The network hasn't been backed up yet."
        at -> "The last backup was #{ago(System.os_time(:millisecond) - at)}."
      end

    title = if standing.problem, do: "Backups couldn't complete the backup", else: "Backup overdue"

    if owner = OneCore.User.first_owner() do
      Call.app(call, "notifications").send(call, %{
        "title" => title,
        "text" => when_last,
        "to" => owner,
        "section" => "backups"
      })
    end
  end

  defp ago(ms) when ms < 2 * 3_600_000, do: "#{div(ms, 60_000)} minutes ago"
  defp ago(ms) when ms < 2 * 86_400_000, do: "#{div(ms, 3_600_000)} hours ago"
  defp ago(ms), do: "#{div(ms, 86_400_000)} days ago"

  # The state, from the backup under way (`run`), what's wrong and when the last backup was made.
  defp state(%{"beat" => beat}, _problem, _last, now), do: if(now - beat < Run.stale(), do: "backing_up", else: "interrupted")
  defp state(nil, %{"kind" => "check"}, _last, _now), do: "changed"
  defp state(nil, %{}, _last, _now), do: "failed"
  defp state(nil, nil, nil, _now), do: "never"
  defp state(nil, nil, _last, _now), do: "backed_up"

  defp owner!(call) do
    cond do
      call.subject != "network" -> raise Call.Refused, "Backups are the network's: ask for the network (ONE_SUBJECT=network)."
      not Call.owns?(call) -> raise Call.Refused, "Only the network's owners see and change its backups."
      true -> :ok
    end
  end

  defp owned("status", _inputs, call) do
    {standing, every, backups, size} =
      transaction(call, fn db ->
        {standing(db), setting(db, "every"),
         query(db, "select name, at, took, blobs, bytes, sent, sent_bytes from backups order by at desc"),
         query(db, "select (select coalesce(sum(stored), 0) from objects) + (select coalesce(sum(stored), 0) from backups) as size")}
      end)

    %{
      every: every,
      retention: @retention,
      where: Backups.Destination.where(),
      size: hd(size)["size"],
      last: List.first(backups),
      backups: backups,
      overdue: standing.overdue,
      state: standing.state,
      running: with(%{} = run <- standing.run, do: %{at: run["at"], machine: Service.name(run["server"])}),
      problem: standing.problem
    }
  end

  defp owned("now", _inputs, call) do
    try do
      case Run.now(call) do
        {:failed, why} -> raise why
        :running -> %{backup: nil, running: running(call)}
        backup -> %{backup: backup, running: nil}
      end
    after
      stand(call)
    end
  end

  # How often is kept in the storage too, beside its backups' lists, where a restore, which brings back none of this
  # app's own database, has it read back (`Run`).
  defp owned("schedule", %{"every" => every}, call) do
    Backups.Destination.put(Backups.Destination.open(), "settings/every", every)

    transaction(call, fn db ->
      query(db, "insert or replace into settings (name, value) values ('every', ?)", [every])
    end)

    %{every: every}
  end

  defp owned("check", _inputs, call), do: Run.check(call)

  defp owned("restore", %{"blobs" => blobs} = inputs, _call), do: Run.restore(inputs["backup"], blobs)

  # The backup under way: when it began, where, and how many blobs it has listed so far, which a backup cut short and
  # the one that takes its place keep (`Run`).
  defp running(call) do
    transaction(call, fn db ->
      [%{"at" => at, "server" => server}] = query(db, "select at, server from run")
      [%{"blobs" => blobs}] = query(db, "select coalesce(max(listed), 0) as blobs from walked")
      %{at: at, machine: Service.name(server), blobs: blobs}
    end)
  end

  @doc """
  Runs `fun` in a transaction on the app's database, with what `query/3` takes as the database.
  """
  def transaction(call, fun) do
    database = Call.app(call, "database")

    database.transaction(call, @schema, fn db ->
      added(database, db)
      fun.({database, db})
    end)
  end

  @doc false
  def query({database, db}, sql, values \\ []), do: database.query(db, sql, values)

  # When the network's storage was first there is kept wherever a server's environment has its bucket. It's looked for
  # first, so a transaction that only reads, as `badge`, writes nothing: one that wrote, even nothing, waited behind
  # every write of a backup under way (`Database.transaction/4`), 4 to 10 s of Settings' badge on 4 Dec.
  defp added(database, db) do
    if System.get_env("BACKUPS_BUCKET") && database.query(db, "select 1 from settings where name = 'added'", []) == [] do
      database.query(db, "insert into settings (name, value) values ('added', ?)", [Integer.to_string(System.os_time(:millisecond))])
    end
  end

  defp setting(db, name) do
    case query(db, "select value from settings where name = ?", [name]) do
      [%{"value" => value}] -> value
      [] -> "day"
    end
  end
end
