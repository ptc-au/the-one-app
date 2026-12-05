// A Chrome profile, as the Vault draws it beside its list (the item type `vault.types` gives): updating it yourself,
// its browser drawn here, which you click and type on as you would Chrome, then save. `Summary` is its row's line in
// the Vault's list.
import { createEffect, createProjection, createSignal, refresh, Show } from "solid-js"
import { Button, call, changed, confirm, Field, Input, leave, List, LiveScreen, navigate, Problem, Row, Screen, Section, Sheet, since, Spinner, Status, Steps, styles, Text, toast, tokens, View } from "ui"
import { discard, list, remove, rename, save, update } from "../server/index.ts"

const look = styles({
  note: { color: tokens.colour.secondaryLabel },
  buttons: { flexDirection: "row", gap: tokens.grid[2] },
})

/** A profile, as `chrome-profiles_list` answers it. */
interface Profile {
  profile: string
  saved?: number
  updating?: { session: string; until: number; state: State; stage?: string; why?: string; window?: string }
}

/** What the Vault gives the component, or the route: the profile by its name, and who it's for. */
interface Props {
  item: string
  subject?: string
}

/** An update's state, as the server keeps it (chrome_profiles.ex's `@steps`). */
type State = "starting" | "opening" | "ready" | "saving" | "discarding" | "failed"
// What a profile's row says while it's being updated.
const SAYS: Record<State, string> = { starting: "Opening…", opening: "Opening…", ready: "Open now, save when you're done", saving: "Saving…", discarding: "Closing…", failed: "Couldn't open" }
/// A time of day, as "3:45 pm".
const time = (at: number) => {
  const date = new Date(at)
  return `${date.getHours() % 12 || 12}:${String(date.getMinutes()).padStart(2, "0")} ${date.getHours() < 12 ? "am" : "pm"}`
}
/// The profile, as `chrome-profiles_list` answers it now, asked again whenever something changed.
function useProfile(props: Props) {
  const profilesAnswer = createProjection(async (): Promise<{ profiles: Profile[] }> => (await list({})) as { profiles: Profile[] })
  const profiles = () => profilesAnswer.profiles
  changed(() => refresh(profilesAnswer))
  return () => profiles().find((p) => p.profile === props.item)
}

/// Its row's line in the Vault: what it's doing while it's being updated, else when it was saved.
export function Summary(props: Props) {
  const profile = useProfile(props)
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
function useFinish(profile: () => string): Finish {
  const [busy, setBusy] = createSignal<"save" | "discard">()
  const finish = async (tool: "save" | "discard") => {
    setBusy(tool)
    await (tool === "save" ? save : discard)({ profile: profile() })
      .then(() => toast(tool === "save" ? `Saved ${profile()}` : `Closed ${profile()} without saving`))
      // A save that fails says so on the update itself, with Try Again.
      .catch(tool === "save" ? () => {} : toast)
    setBusy()
  }
  return { busy, finish }
}

/// Save, in the screen's bar while its browser is open, so it's always in reach, as a sheet's Done is.
function Save(props: { profile: Profile; finish: Finish }) {
  const u = () => props.profile.updating!
  return (
    <Show when={u().state !== "failed" && !u().why}>
      <Button loading={props.finish.busy() === "save" || u().state === "saving"} disabled={u().state !== "ready" || !!props.finish.busy()} onPress={() => props.finish.finish("save")}>
        Save
      </Button>
    </Show>
  )
}

/// The profile's browser, open for its person, in the state its update is in: its steps while it starts, then the
/// browser as it is, Chrome's own window with its tabs, address bar and extensions, which they save from the screen's bar.
function Updating(props: { profile: Profile; subject?: string; finish: Finish }) {
  const p = () => props.profile
  const u = () => p().updating!
  const { busy, finish } = props.finish
  const again = () => update({ profile: p().profile }).catch(toast)
  const session = u().session
  // One function for as long as it's ready, so the list asked again doesn't connect to it again.
  const screen = (inputs: { action: string }) => call("chrome_screen", { session, ...inputs }, { subject: props.subject })
  return (
    <Section heading="Updating">
      {/* A window on its person's own computer is used there, so this says where. */}
      <LiveScreen label="The browser" screen={u().state === "ready" && !u().window ? screen : undefined}>
        <Show when={u().state === "ready" && u().window}>
          <Status heading={`Chrome is open on ${u().window}`} text="Sign in to what you want in its window, then come back here and Save." />
        </Show>
        <Show when={u().state === "failed"}>
          <Problem heading="Couldn't start the browser" text={u().why} action={<Button onPress={again}>Try Again</Button>} />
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
      <Show when={u().state !== "failed" && !(u().state === "ready" && u().why)}>
        <Text style={look.note}>Use it as you would Chrome: sign in to any sites you like. It's saved by itself at {time(u().until)}.</Text>
      </Show>
      <View style={look.buttons}>
        <Button variant="outline" loading={busy() === "discard" || u().state === "discarding"} disabled={!["ready", "failed"].includes(u().state) || !!busy()} onPress={() => finish("discard")}>
          Discard
        </Button>
      </View>
    </Section>
  )
}

/// Opens the profile's browser for its person to update.
function Update(props: { profile: string; subject?: string }) {
  const [busy, setBusy] = createSignal(false)
  const open = async () => {
    setBusy(true)
    await update({ profile: props.profile }).catch(toast)
    setBusy(false)
  }
  return (
    <View style={look.buttons}>
      <Button loading={busy()} onPress={open}>Update Profile</Button>
    </View>
  )
}

/// A new name for the profile.
function Rename(props: Props & { sheet?: string; sheeted: (sheet?: string) => void }) {
  const [busy, setBusy] = createSignal(false)
  const [typed, setTyped] = createSignal(props.item)
  // Opened again, it starts from the name it's given, or has, not from what was typed and left.
  const asking = () => props.sheet === "rename"
  createEffect(asking, (now) => void (now && setTyped(props.item)))
  const send = async () => {
    const name = typed().trim()
    if (!name) return
    setBusy(true)
    await rename({ profile: props.item, name })
      .then(() => (props.sheeted(), navigate(`/${encodeURIComponent(name)}`, {}, { replace: true })))
      .catch(toast)
    setBusy(false)
  }
  return (
    <Sheet heading="Rename Profile" open={asking()} onClose={() => props.sheeted()}>
      <Field label="Name">
        <Input required autoFocus value={typed()} onChangeText={setTyped} onSubmitEditing={send} />
      </Field>
      <Button loading={busy()} onPress={send}>Rename</Button>
    </Sheet>
  )
}

/// The profile: updating it.
export default function ChromeProfile(props: Props) {
  const profile = useProfile(props)
  const finish = useFinish(() => props.item)
  const [sheet, sheeted] = createSignal<string>()
  // Deleting says so at once, on its row, until it's gone.
  const [deleting, setDeleting] = createSignal(false)
  const deleteProfile = async () => {
    const yes = await confirm({ heading: `Delete ${props.item}?`, text: "It's in Recently Deleted for 30 days, then gone, with everything signed in on it.", action: "Delete", destructive: true })
    if (!yes) return
    setDeleting(true)
    await remove({ profile: props.item }).then(() => leave()).catch(toast)
    setDeleting(false)
  }
  return (
    <Screen heading={props.item} back action={<Show when={profile()?.updating?.session ? profile() : undefined}>{(p) => <Save profile={p()} finish={finish} />}</Show>}>
      <Show when={profile()}>
        {(p) => (
          <>
            <Show when={p().updating?.session} keyed fallback={<Update profile={p().profile} subject={props.subject} />}>
              <Updating profile={p()} subject={props.subject} finish={finish} />
            </Show>
            <List>
              <Row heading="Rename…" onPress={() => sheeted("rename")} />
            </List>
            <List>
              <Row heading={deleting() ? "Deleting…" : "Delete Profile…"} destructive end={deleting() ? <Spinner /> : undefined} onPress={deleting() ? undefined : deleteProfile} />
            </List>
          </>
        )}
      </Show>
      <Rename {...props} sheet={sheet()} sheeted={sheeted} />
    </Screen>
  )
}
