// Let In: a new device's code, which this device scanned (a link with `let_in`, as a phone's camera opens it here),
// named before anyone lets it in: what it calls itself, roughly where it asked from and when, which are the guard
// against someone getting you to scan their code. Let In signs it in as you (`sign-in_approve`); Not Me tells it no
// (`sign-in_deny`), and its screen says so. An app whose code carries its key (`key`), let in from a device that holds
// its person's key, holds it too where Unlock my Vault there too is on: it's encrypted to that key here
// (`encryption_hand_over`), so nothing between them reads it. Unlock does that alone, for a device of theirs that's in
// and asked for the key (Unlock with a QR code, `unlock`).
import { createProjection, createSignal, Show } from "solid-js"
import { Button, call, Errored, Icon, List, Loading, Row, since, Spinner, styles, Switch, Text, toast, tokens, View } from "ui"
import { approve, deny, scanned as scan } from "../server/index.ts"

const look = styles({
  sheet: { gap: tokens.grid[4], alignItems: "stretch" },
  top: { alignItems: "center", gap: tokens.grid[3] },
  glyph: { width: tokens.grid[12], height: tokens.grid[12], alignItems: "center", justifyContent: "center", borderRadius: tokens.radius.medium, backgroundColor: tokens.colour.quinaryLabel },
  heading: { font: tokens.type.title, textAlign: "center" },
  warning: { flexDirection: "row", gap: tokens.grid[2], alignItems: "flex-start" },
  warns: { color: tokens.colour.warningLabel, paddingTop: tokens.grid[0.5] },
  words: { flexShrink: 1 },
  answers: { gap: tokens.grid[2] },
})

/** What `sign-in_scanned` says of a code. */
interface Scanned {
  code: string
  name: string
  kind: "browser" | "app"
  key: string | null
  x_wing: string | null
  where: string | null
  asked: string
}

const json = <T,>(tool: string, inputs?: object): Promise<T> => call(tool, inputs).then(JSON.parse)

/** What `encryption_key` says of this device and the devices asking for the key. */
interface Held {
  slot: string | null
  asking: { device: string; name: string; x_wing: string | null }[]
}

/** Whether this device holds its person's key, so it can hand it over: a browser never does. */
const holdsKey = () => json<Held>("encryption_key").then((held) => !!held.slot)

/** Hands this device's person's key to the device `key`, encrypted to the X-Wing key it published, `x_wing`, here (`device-key`). */
const handOver = (key: string, name: string, x_wing: string | null) => call("encryption_hand_over", { device: key, name, ...(x_wing && { x_wing }) })

/// `<LetIn code="WDJBMJHT" onDone={close} />`: the device showing `code`, which `onDone` is told was let in (its
/// name), or not (nothing), once it's answered.
export function LetIn(props: { code: string; key?: string; onDone: (name?: string) => void }) {
  const scanned = createProjection(() => scan({ code: props.code }) as Promise<Scanned>)
  const holds = createProjection(() => holdsKey().then((holds) => ({ holds })))
  const [vault, setVault] = createSignal(true)
  // The key its code carries is the device's own, which the network says too: one the network says otherwise isn't
  // trusted with the key, as a network that lied would have it encrypted to its own.
  const keyed = () => scanned.kind === "app" && !!props.key && scanned.key === props.key
  const unlocks = () => keyed() && holds.holds && vault()
  const [working, setWorking] = createSignal<"in" | "not">()
  const answer = (yes: boolean) => async () => {
    setWorking(yes ? "in" : "not")
    try {
      await (yes ? approve : deny)({ code: props.code })
      if (yes && unlocks()) {
        await handOver(props.key!, scanned.name, scanned.x_wing).then(
          () => toast(`${scanned.name} is signed in, with your Vault unlocked`),
          (error: Error) => toast(new Error(`${scanned.name} is signed in, but your Vault stays locked there: ${error.message}`)),
        )
      } else if (yes) toast(`${scanned.name} is signed in`)
      props.onDone(yes ? scanned.name : undefined)
    } catch (error) {
      toast(error as Error)
    } finally {
      setWorking()
    }
  }
  return (
    <Errored heading="Can't let this device in">
      <Loading fallback={<Spinner delay />}>
        <View style={look.sheet}>
          <View style={look.top}>
            <View style={look.glyph}>
              <Icon name={scanned.kind === "browser" ? "globe" : "devices"} large />
            </View>
            <Text role="heading" aria-level={2} style={look.heading}>
              Let this device in?
            </Text>
          </View>
          <List>
            <Row heading={scanned.name} text={[scanned.where && `Near ${scanned.where}`, since(scanned.asked)].filter(Boolean).join(" · ")} chevron={false} />
            <Show when={keyed() && holds.holds}>
              <Row
                heading="Unlock my Vault there too"
                text="It can open your passwords and sign-ins."
                end={<Switch aria-label="Unlock my Vault there too" value={vault()} onValueChange={setVault} />}
              />
            </Show>
          </List>
          <View style={look.warning}>
            <View style={look.warns}>
              <Icon name="warning-circle" />
            </View>
            <Text style={look.words}>It will be signed in as you. Only let in a device you're using now.</Text>
          </View>
          <View style={look.answers}>
            <Button loading={working() === "in"} disabled={!!working()} onPress={answer(true)}>
              Let In
            </Button>
            <Button variant="ghost" loading={working() === "not"} disabled={!!working()} onPress={answer(false)}>
              Not Me
            </Button>
          </View>
        </View>
      </Loading>
    </Errored>
  )
}

/// `<Unlock device={key} onDone={close} />`: Unlock with a QR code, from the device that holds its person's key: the
/// device whose code this one scanned, which is theirs and asked for the key, is named, and Unlock hands it over.
export function Unlock(props: { device: string; onDone: () => void }) {
  const asking = createProjection(async () => {
    const held = await json<Held>("encryption_key")
    const asked = held.asking.find((device) => device.device === props.device)
    if (!held.slot) throw new Error("This device's Vault is locked too. Scan the code with one where it's unlocked.")
    if (!asked) throw new Error("That device hasn't asked for your key. Open Unlock Your Vault on it, then scan its code again.")
    return asked
  })
  const [working, setWorking] = createSignal<"unlock" | "not">()
  const answer = (yes: boolean) => async () => {
    setWorking(yes ? "unlock" : "not")
    try {
      if (yes) await handOver(props.device, asking.name, asking.x_wing)
      else await call("encryption_revoke", { device: props.device })
      if (yes) toast(`Your Vault is unlocked on ${asking.name}`)
      props.onDone()
    } catch (error) {
      toast(error as Error)
    } finally {
      setWorking()
    }
  }
  return (
    <Errored heading="Can't unlock your Vault there">
      <Loading fallback={<Spinner delay />}>
        <View style={look.sheet}>
          <View style={look.top}>
            <View style={look.glyph}>
              <Icon name="devices" large />
            </View>
            <Text role="heading" aria-level={2} style={look.heading}>
              Unlock your Vault there?
            </Text>
          </View>
          <List>
            <Row heading={asking.name} text="Asked for your key" chevron={false} />
          </List>
          <View style={look.warning}>
            <View style={look.warns}>
              <Icon name="warning-circle" />
            </View>
            <Text style={look.words}>It will open your passwords and sign-ins. Only unlock a device of yours that you're using now.</Text>
          </View>
          <View style={look.answers}>
            <Button loading={working() === "unlock"} disabled={!!working()} onPress={answer(true)}>
              Unlock
            </Button>
            <Button variant="ghost" loading={working() === "not"} disabled={!!working()} onPress={answer(false)}>
              Not Me
            </Button>
          </View>
        </View>
      </Loading>
    </Errored>
  )
}
