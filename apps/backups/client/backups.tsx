// Backups: when the network was last backed up and how big the backups are, or what's wrong; how often they're made and
// which are kept; its backups, Restore and Check. Backups are the network's, so every call is for the network.
import { createProjection, createSignal, Match, refresh, Show, Switch } from "solid-js"
import { Button, call, changed, date, Errored, Field, Input, List, Loading, plural, Problem, RadioGroup, Row, Screen, Section, Select, Sheet, since, size, Spinner, Status, styles, Text, toast, tokens } from "ui"

const look = styles({
  note: { color: tokens.colour.secondaryLabel },
})

/** A backup made. */
interface Backup {
  name: string
  at: number
  bytes: number
  sent_bytes: number
  took: number
}

/** How backups stand, as `backups_status` answers it. */
interface Standing {
  where: string
  size: number
  last?: { at: number }
  /** No backup has finished within its schedule and a day. */
  overdue: boolean
  state: "never" | "backing_up" | "backed_up" | "failed" | "changed" | "interrupted"
  running?: { at: number; machine?: string }
  problem?: { kind: string; text: string }
  backups: Backup[]
  /** How often backups are made, and which are kept. */
  every: string
  retention: string
}

const network = { subject: "network" }
const statusAnswer = createProjection(() => call("backups_status", {}, network).then((text): Standing => JSON.parse(text)))
const status = () => statusAnswer
changed(() => refresh(statusAnswer))

/// When a backup was made: its day (`date`, never broken across lines) and time, "Dec 28, 2025, 2:30 PM".
const when = (at: number) => `${date(at)}, ${time.format(at)}`
/// How long something took: "40 ms", "14 s", "3 min".
const took = (ms: number) => (ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`)
/// A name as relation tuples say it, short: "users/andre" is "andre".
const short = (who?: string) => String(who ?? "").replace(/^(users|groups)\//, "")

const time = new Intl.DateTimeFormat(undefined, { timeStyle: "short" })
/// When it was last backed up, as a sentence.
const lastBackup = (standing: Standing) => (standing.last ? `The last backup was ${since(standing.last.at)}.` : "It hasn't been backed up yet.")

/// Does something, says why if it couldn't, and shows everything as it is after. → whether it was done.
async function doing<T>(does: () => Promise<T>): Promise<T | true | false> {
  try {
    const result = await does()
    return result ?? true
  } catch (error) {
    toast(error as Error)
    return false
  } finally {
    refresh(statusAnswer)
  }
}

/// What's open, as the section's screen says it (`settings_section`'s own arguments): the form to restore from, `restore`
/// (the backup, or nothing for the newest), a step Back goes back from. The form is filled in with what its tool would
/// be given, where it's said: `blobs`.
interface Open {
  restore?: string
  blobs?: string
}
interface Shown {
  inputs: Open
  show: (inputs?: Open) => void
}
const [working, setWorking] = createSignal<string>()

/// `does` under way on the button `which`, which shows it's working until it's done.
const press = (which: string, does: () => Promise<unknown>) => async () => {
  setWorking(which)
  await doing(does)
  setWorking()
}

const schedules = [
    { value: "hour", label: "Every Hour" },
    { value: "day", label: "Every Day" },
    { value: "week", label: "Every Week" },
    { value: "never", label: "Manually" },
]

/// Backups' own screen: what's wrong with them, where they go, the backups, Restore and Check.
function Standings(props: { standing: Standing; show: Shown["show"] }) {
  const standing = () => props.standing
  const check = press("check", async () => {
    const checked = JSON.parse(await call("backups_check", {}, network)) as { backup: string | null; objects?: number }
    toast(checked.backup ? `Read back ${checked.objects} objects. Every one is as it was sent.` : "There's no backup yet.")
  })
  const on = () => (standing().running?.machine ? ` on ${standing().running!.machine}` : "")
  return (
    <>
      <Switch>
        <Match when={standing().state === "backing_up"}>
          <Status heading="Backing up…" text={`Since ${time.format(standing().running!.at)}${on()}.`} />
        </Match>
        <Match when={standing().state === "failed"}>
          <Problem heading="Backups couldn't complete the backup" text={[lastBackup(standing()), standing().problem?.text].filter(Boolean).join(" ")} />
        </Match>
        <Match when={standing().state === "changed"}>
          <Problem heading="What's in the storage was changed" text="Part of the newest backup isn't there as it was sent. Back up now to send it again." />
        </Match>
        <Match when={standing().overdue && standing().state !== "backing_up"}>
          <Problem heading="Backup overdue" text={lastBackup(standing())} />
        </Match>
        <Match when={standing().state === "interrupted"}>
          <Problem warn heading="The last backup was cut short" text={`It stopped${on()} before it finished, at ${time.format(standing().running!.at)}. Backing up again sends only what it didn't.`} />
        </Match>
        <Match when={standing().state === "never"}>
          <Status heading="Not backed up yet" text="Back up now to make the first backup." />
        </Match>
      </Switch>
      <List>
        <Row heading="Last Backup" end={standing().last ? since(standing().last!.at) : "Never"} />
        <Row heading="Bucket" text={standing().where} />
        <Row heading="Size" end={size(standing().size)} />
      </List>
      <Show when={standing().backups.length}>
        <Section heading="Backups">
          <List each={standing().backups} keyed={(backup) => backup.name}>
            {(backup) => <Row heading={when(backup().at)} text={`${size(backup().bytes)} · ${size(backup().sent_bytes)} sent · ${took(backup().took)}`} onPress={() => props.show({ restore: backup().name })} />}
          </List>
        </Section>
        <List>
          <Row heading="Restore…" onPress={() => props.show({ restore: "" })} />
          <Row heading="Check" end={working() === "check" ? <Spinner /> : undefined} onPress={working() === "check" ? undefined : check} />
        </List>
      </Show>
    </>
  )
}

/// Brings back what a backup holds that's gone: someone's data, what one app keeps for them, or one file. What's
/// there now stays as it is.
function RestoreSheet(props: { standing: Standing; from?: string; blobs?: string; show: Shown["show"] }) {
  return (
    <Sheet heading="Restore" open={props.from !== undefined} onClose={() => props.show()}>
      <Restore standing={props.standing} from={props.from || undefined} blobs={props.blobs} show={props.show} />
    </Sheet>
  )
}

/// What `blobs` names, as the form says it: someone's data (`users/alice/`), one app's of theirs
/// (`users/alice/own/notes/`), or one file.
function named(blobs = "") {
  const app = /^((?:users|groups)\/[^/]+|network)\/(?:own|made)\/([^/]+)\/$/.exec(blobs)
  if (app) return { what: "app", whose: app[1], app: app[2], file: "" }
  const whose = /^((?:users|groups)\/[^/]+|network)\/$/.exec(blobs)
  if (whose) return { what: "whose", whose: whose[1], file: "" }
  return { what: blobs ? "file" : "whose", file: blobs }
}

function Restore(props: { standing: Standing; from?: string; blobs?: string; show: Shown["show"] }) {
  const [what, setWhat] = createSignal(() => named(props.blobs).what)
  const [backup, setBackup] = createSignal<string | undefined>(props.from)
  const [whose, setWhose] = createSignal<string | undefined>(() => named(props.blobs).whose)
  const [app, setApp] = createSignal<string | undefined>(() => named(props.blobs).app)
  const [file, setFile] = createSignal(() => named(props.blobs).file)
  const [missing, setMissing] = createSignal(false)
  const choicesAnswer = createProjection(async (): Promise<{ owners: { value: string; label: string }[]; apps: { value: string; label: string }[] }> => {
    const listed = <T,>(tool: string, key: string) => call(tool).then((text): T[] => JSON.parse(text)[key])
    const [people, groups, marketplace] = await Promise.all([
      listed<{ who: string; called?: string; joined?: boolean }>("sign-in_everyone", "people"),
      listed<{ group: string; called: string }>("permissions_groups", "groups"),
      listed<{ app: string | null; name: string; title: string }>("app-store_marketplace", "apps"),
    ])
    const owners = [
      ...people.filter((one) => one.joined).map((one) => ({ value: one.who, label: one.called ?? short(one.who) })),
      ...groups.map((group) => ({ value: group.group, label: group.called })),
      { value: "network", label: "Everyone" },
    ]
    const apps = [...new Map(marketplace.filter((app) => app.app).map((app) => [app.name, app.title])).entries()].map(([value, label]) => ({ value, label }))
    return { owners, apps }
  })
  const choices = () => choicesAnswer
  const backupsOf = () => props.standing.backups.map((backup) => ({ value: backup.name, label: when(backup.at) }))
  const restore = async () => {
    // What a select has chosen until someone picks another is its first.
    const owner = whose() ?? choices().owners[0]?.value
    const which = app() ?? choices().apps[0]?.value
    if (what() === "file" ? !file().trim() : false) return setMissing(true)
    const blobs = what() === "file" ? [file().trim()] : what() === "app" ? [`${owner}/own/${which}/`, `${owner}/made/${which}/`] : [`${owner}/`]
    setWorking("restore")
    const result = await doing(async () => {
      let restored = 0
      for (const one of blobs) restored += JSON.parse(await call("backups_restore", { backup: backup() ?? props.standing.backups[0]?.name, blobs: one }, network)).restored.length
      return restored ? `Brought back ${plural(restored, "file")}.` : "Nothing was gone, so nothing changed."
    })
    setWorking()
    if (result) {
      toast(String(result))
      props.show()
    }
  }
  return (
    <>
      <Field label="From">
        <Select.Root items={backupsOf()} value={backup() ?? props.standing.backups[0]?.name} onValueChange={setBackup} />
      </Field>
      <Field label="What">
        <RadioGroup value={what()} onValueChange={setWhat} options={[{ value: "whose", label: "Someone's Data" }, { value: "app", label: "One App's Data" }, { value: "file", label: "One File" }]} />
      </Field>
      <Errored heading="Can't show what can be restored">
        <Show when={what() !== "file"}>
          <Field label="Owner">
            <Loading fallback={<Spinner delay />}>
              <Select.Root items={choices().owners} value={whose() ?? choices().owners[0]?.value} onValueChange={setWhose} />
            </Loading>
          </Field>
        </Show>
        <Show when={what() === "app"}>
          <Field label="App">
            <Loading fallback={<Spinner delay />}>
              <Select.Root items={choices().apps} value={app() ?? choices().apps[0]?.value} onValueChange={setApp} />
            </Loading>
          </Field>
        </Show>
      </Errored>
      <Show when={what() === "file"}>
        <Field label="File" hint="Its whole name in the network, as users/alice/made/notes/7/photo.jpg." error={missing() && !file().trim() ? "Fill in this field." : undefined}>
          <Input autoCapitalize="none" autoCorrect={false} spellCheck={false} value={file()} onChangeText={setFile} onSubmitEditing={restore} required />
        </Field>
      </Show>
      <Text style={look.note}>Only what's gone comes back. Nothing that's there now changes.</Text>
      <Button loading={working() === "restore"} onPress={restore}>Restore</Button>
    </>
  )
}

function Backups(props: { standing: Standing } & Shown) {
  const now = press("now", () => call("backups_now", {}, network))
  const schedule = (every: string) => every !== props.standing.every && doing(() => call("backups_schedule", { every }, network))
  return (
    <>
      <Screen heading="Backups" back action={<Button loading={working() === "now" || props.standing.state === "backing_up"} onPress={now}>Back Up Now</Button>}>
        <Standings standing={props.standing} show={props.show} />
        <Section heading="Schedule">
          <List>
            <Row heading="Back Up" end={<Select.Root aria-label="Back Up" items={schedules} value={props.standing.every} onValueChange={schedule} />} />
          </List>
          <Text style={look.note}>{props.standing.retention}</Text>
        </Section>
      </Screen>
      <RestoreSheet standing={props.standing} from={props.inputs.restore} blobs={props.inputs.blobs} show={props.show} />
    </>
  )
}

/// Backups, as Settings draws it, told its screen (`Open`).
export default function BackupsSection(props: Shown) {
  return (
  <Errored heading="Can't show backups" screen={{ heading: "Backups", back: true }}>
    <Loading fallback={<Screen heading="Backups" back><Spinner delay /></Screen>}>
      <Backups standing={status()} inputs={props.inputs} show={props.show} />
    </Loading>
  </Errored>
)
}
