// A Chrome profile, as the Vault draws it beside its list (the item type `vault.types` gives): opening it in a window of
// its person's own, which nothing else uses, said where it is on their own computer, drawn here where its screen is a
// server's, then saving. `Summary` is its row's line in the Vault's list.
import { createEffect, createProjection, createSignal, refresh, Show } from "solid-js"
import { Button, call, changed, confirm, Field, Input, List, LiveScreen, Problem, Row, Screen, Section, Sheet, since, Spinner, Status, Steps, styles, Text, toast, tokens, View } from "ui"

const look = styles({
  note: { color: tokens.colour.secondaryLabel },
  buttons: { flexDirection: "row", gap: tokens.grid[2] },
})

/** A profile, as `chrome_profiles` answers it. */
interface Profile {
  profile: string
  saved?: number
  updating?: { session: string; until: number; state: State; stage?: string; why?: string; window?: string }
}

/** What the Vault gives the component: the profile by its name, who it's for, the sheet of its own that's open (`sheet`, `rename`; a screen of the Vault, which `sheeted` goes to), filled in with `name` (`rename`'s), and what to do once it's renamed or gone. */
interface Props {
  item: string
  subject?: string
  sheet?: string
  name?: string
  sheeted?: (sheet?: string) => void
  open?: (item: string) => void
  close?: () => void
}

/** An update's state, as the server keeps it (`STEPS` in the server's index.ts). */
type State = "starting" | "opening" | "ready" | "saving" | "discarding" | "failed" | "closed"
// What a profile's row says while it's being updated.
const SAYS: Record<State, string> = { starting: "Opening…", opening: "Opening…", ready: "Open in your own window", saving: "Saving…", discarding: "Closing…", failed: "Couldn't open", closed: "Chrome was closed" }
/// A time of day, as "3:45 pm".
const time = (at: number) => {
  const date = new Date(at)
  return `${date.getHours() % 12 || 12}:${String(date.getMinutes()).padStart(2, "0")} ${date.getHours() < 12 ? "am" : "pm"}`
}
/// The profile, as `chrome_profiles` answers it now, asked again whenever something changed, and by `reload`, which what's
/// done to the profile calls once it's done, so its screen follows it whatever else it was told.
function useProfile(props: Props) {
  const profilesAnswer = createProjection(() => call("chrome_profiles", {}, { subject: props.subject }).then((text): { profiles: Profile[] } => JSON.parse(text)))
  const profiles = () => profilesAnswer.profiles
  const reload = () => refresh(profilesAnswer)
  changed(reload)
  return { profile: () => profiles().find((p) => p.profile === props.item), reload }
}

/// Its row's line in the Vault: what it's doing while it's being updated, else when it was saved.
export function Summary(props: Props) {
  const { profile } = useProfile(props)
  const line = () => {
    const p = profile()
    if (!p) return ""
    if (p.updating) return SAYS[p.updating.state]
    return p.saved ? `Saved ${since(p.saved)}` : "New: open it to sign in"
  }
  return <>{line()}</>
}

/** Saving or discarding an update, which its screen's bar and its own buttons both do. */
type Finish = { busy: () => "save" | "discard" | undefined; finish: (tool: "save" | "discard") => Promise<void> }

/// Saves or discards the profile's update, saying which is under way.
function useFinish(profile: () => string, session: () => string | undefined, reload: () => void, subject?: string): Finish {
  const [busy, setBusy] = createSignal<"save" | "discard">()
  const finish = async (tool: "save" | "discard") => {
    setBusy(tool)
    await call(`chrome_${tool}_profile`, { profile: profile(), session: session() }, { subject })
      .then(() => toast(tool === "save" ? `Saved ${profile()}` : `Closed ${profile()} without saving`))
      // A save that fails says so on the update itself, with Try Again.
      .catch(tool === "save" ? () => {} : toast)
    setBusy()
    reload()
  }
  return { busy, finish }
}

/// Save, in the screen's bar while its browser is open, so it's always in reach, as a sheet's Done is.
function Save(props: { profile: Profile; finish: Finish }) {
  const u = () => props.profile.updating!
  return (
    <Show when={!["failed", "closed"].includes(u().state) && !u().why}>
      <Button loading={props.finish.busy() === "save" || u().state === "saving"} disabled={u().state !== "ready" || !!props.finish.busy()} onPress={() => props.finish.finish("save")}>
        Save
      </Button>
    </Show>
  )
}

/// The profile's browser, open for its person, in the state its update is in: its steps while it starts, then the
/// browser as it is, Chrome's own window with its tabs, address bar and extensions, which they save from the screen's bar.
function Updating(props: { profile: Profile; subject?: string; finish: Finish; reload: () => void }) {
  const p = () => props.profile
  const u = () => p().updating!
  const subject = { subject: props.subject }
  const { busy, finish } = props.finish
  const again = () => call("chrome_update_profile", { profile: p().profile }, subject).catch(toast).finally(props.reload)
  const session = u().session
  // One function for as long as it's ready, so the list asked again doesn't connect to it again.
  const screen = (inputs: { action: string }) => call("chrome_screen", { session, ...inputs }, subject)
  return (
    <Section heading="Updating">
      {/* A window on its person's own computer is used there, so this says where. */}
      <LiveScreen label="The browser" screen={u().state === "ready" && !u().window ? screen : undefined}>
        <Show when={u().state === "ready" && u().window}>
          <Status heading={`Chrome is open on ${u().window}`} text="It's your own window: sign in to what you want in it, then come back here and Save. It's yours alone until you do." />
        </Show>
        <Show when={u().state === "failed"}>
          <Problem heading="Couldn't start the browser" text={u().why} action={<Button onPress={again}>Try Again</Button>} />
        </Show>
        <Show when={u().state === "closed"}>
          <Problem heading="Chrome was closed" text={`${p().profile} is as it was last saved, so nothing is lost.`} action={<Button onPress={again}>Open Again</Button>} />
        </Show>
        <Show when={u().state === "starting" || u().state === "opening"}>
          <Steps
            steps={["Getting a browser ready", `Opening ${p().profile}`]}
            at={u().state === "starting" ? 0 : 1}
          />
        </Show>
        <Show when={u().state === "saving" || u().state === "discarding"}>
          <Status heading={u().state === "saving" ? `Saving ${p().profile}…` : "Closing the browser…"} text={u().stage} />
        </Show>
      </LiveScreen>
      <Show when={u().state === "ready" && u().why}>
        {/* The first paragraph is what its person reads; why it failed is under Show Details. */}
        <Problem
          heading={`Couldn't save ${p().profile}`}
          text={`Everything in its browser is kept, so nothing is lost.\n\n${u().why}`}
          action={<Button loading={busy() === "save"} disabled={!!busy()} onPress={() => finish("save")}>Try Again</Button>}
        />
      </Show>
      <Show when={!["failed", "closed"].includes(u().state) && !(u().state === "ready" && u().why)}>
        <Text style={look.note}>Use it as you would Chrome: it's your own window, and nothing else uses the profile while it's open. Sign in to any sites you like. It's saved by itself at {time(u().until)}.</Text>
      </Show>
      <View style={look.buttons}>
        <Button variant="outline" loading={busy() === "discard" || u().state === "discarding"} disabled={!["ready", "failed", "closed"].includes(u().state) || !!busy()} onPress={() => finish("discard")}>
          Discard
        </Button>
      </View>
    </Section>
  )
}

/// Opens the profile's browser for its person to update: their own Chrome window, which nothing else can use.
function Update(props: { profile: string; subject?: string; reload: () => void }) {
  const [busy, setBusy] = createSignal(false)
  const update = async () => {
    setBusy(true)
    await call("chrome_update_profile", { profile: props.profile }, { subject: props.subject }).catch(toast)
    setBusy(false)
    props.reload()
  }
  return (
    <Section heading="Your own window">
      <Text style={look.note}>It opens {props.profile} in a Chrome window of your own, on your computer: yours alone, so nothing else uses the profile until you save or close it.</Text>
      <View style={look.buttons}>
        <Button loading={busy()} onPress={update}>Open My Window</Button>
      </View>
    </Section>
  )
}

/// A new name for the profile.
function Rename(props: Props) {
  const [busy, setBusy] = createSignal(false)
  const [typed, setTyped] = createSignal(props.name ?? props.item)
  // Opened again, it starts from the name it's given, or has, not from what was typed and left.
  const asking = () => props.sheet === "rename"
  createEffect(asking, (now) => void (now && setTyped(props.name ?? props.item)))
  const send = async () => {
    const name = typed().trim()
    if (!name) return
    setBusy(true)
    await call("chrome_rename_profile", { profile: props.item, name }, { subject: props.subject })
      .then(() => (props.sheeted?.(), props.open?.(name)))
      .catch(toast)
    setBusy(false)
  }
  return (
    <Sheet heading="Rename Profile" open={asking()} onClose={() => props.sheeted?.()}>
      <Field label="Name">
        <Input required autoFocus value={typed()} onChangeText={setTyped} onSubmitEditing={send} />
      </Field>
      <Button loading={busy()} onPress={send}>Rename</Button>
    </Sheet>
  )
}

/// The profile: updating it.
export default function ChromeProfile(props: Props) {
  const { profile, reload } = useProfile(props)
  const finish = useFinish(() => props.item, () => profile()?.updating?.session, reload, props.subject)
  // Deleting says so at once, on its row, until it's gone.
  const [deleting, setDeleting] = createSignal(false)
  const remove = async () => {
    const yes = await confirm({ heading: `Delete ${props.item}?`, text: "It's in Recently Deleted for 30 days, then gone, with everything signed in on it.", action: "Delete", destructive: true })
    if (!yes) return
    setDeleting(true)
    await call("chrome_remove_profile", { profile: props.item }, { subject: props.subject }).then(() => props.close?.()).catch(toast)
    setDeleting(false)
  }
  return (
    <Screen heading={props.item} back action={<Show when={profile()?.updating?.session ? profile() : undefined}>{(p) => <Save profile={p()} finish={finish} />}</Show>}>
      <Show when={profile()}>
        {(p) => (
          <>
            <Show when={p().updating?.session} keyed fallback={<Update profile={p().profile} subject={props.subject} reload={reload} />}>
              <Updating profile={p()} subject={props.subject} finish={finish} reload={reload} />
            </Show>
            <List>
              <Row heading="Rename…" onPress={() => props.sheeted?.("rename")} />
            </List>
            <List>
              <Row heading={deleting() ? "Deleting…" : "Delete Profile…"} destructive end={deleting() ? <Spinner /> : undefined} onPress={deleting() ? undefined : remove} />
            </List>
          </>
        )}
      </Show>
      <Rename {...props} />
    </Screen>
  )
}
