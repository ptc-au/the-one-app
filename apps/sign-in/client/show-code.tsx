// Show Code: the code a device of this person's shows for another device to scan, which signs that one's browser in
// as them (`sign-in_phone_code`). It's hidden until Show Code, as anyone who scans it is signed in, works once, lasts
// two minutes and is made again a few seconds before it ends. Once a browser it signed in is listed among their
// devices (`from` this device), it says so, with Not You? Sign It Out, which signs out only that one. Add a Device
// draws it, and Get the App's phone card (`component("sign-in", "show-code")`).
import { createEffect, createMemo, createProjection, createSignal, onCleanup, refresh, Show } from "solid-js"
import { Button, call, changed, client, Errored, Icon, List, Loading, Problem, QrCode, Row, styles, Text, toast, tokens, View, visible } from "ui"

const look = styles({
  shown: { alignSelf: "stretch", alignItems: "center", gap: tokens.grid[3], textAlign: "center" },
  said: { gap: tokens.grid[1], alignItems: "center" },
  under: { alignSelf: "stretch", gap: tokens.grid[2], alignItems: "center" },
  grey: { color: tokens.colour.secondaryLabel, font: tokens.type.small },
  heading: { font: tokens.type.headline },
  warning: { flexDirection: "row", gap: tokens.grid[2], alignItems: "flex-start", textAlign: "start", width: "100%", maxWidth: tokens.length.narrow },
  warns: { color: tokens.colour.warningLabel },
  words: { flexShrink: 1, color: tokens.colour.secondaryLabel, font: tokens.type.caption },
  done: { width: tokens.grid[12], height: tokens.grid[12], alignItems: "center", justifyContent: "center", borderRadius: tokens.radius.full, backgroundColor: tokens.colour.label, color: tokens.colour.background },
})

/** A browser as `sign-in_devices` lists it. */
type Browser = { id: string; kind: string; name: string; added: string; from?: string | null }

/** How often the devices are asked again while the code shows: nothing says when a browser it signed in comes. */
const ASKED_AGAIN = 3000

const json = <T,>(tool: string, inputs?: object): Promise<T> => call(tool, inputs).then(JSON.parse)

/// `<ShowCode />`: this device's code for another to scan, `onDone` told once a browser it signed in is listed, by
/// its name. With `open`, it's shown from the start, as a step that's about it alone does. `scanner` names the device
/// that will scan it, as its words say ("your phone"), where that's known; else it's "the new device". `to` is the
/// network's page the device that scans it goes on to once it's signed in (`/download`), else its Home Screen.
export default function ShowCode(props: { open?: boolean; scanner?: string; to?: string; onDone?: (name: string) => void }) {
  const here = createMemo(() => client())
  const [shown, setShown] = createSignal(!!props.open)
  const [now, setNow] = createSignal(Date.now())
  // The browsers already signed in by this device's codes, so only a new one says it was just signed in.
  const mine = createProjection(() => json<{ devices: Browser[] }>("sign-in_devices"))
  onCleanup(changed(() => refresh(mine)))
  let before: Set<string> | undefined
  const ticking = setInterval(() => setNow(Date.now()), 1000)
  const asking = setInterval(() => shown() && visible() && refresh(mine), ASKED_AGAIN)
  onCleanup(() => [ticking, asking].forEach(clearInterval))

  // The code, made once it's shown and again a few seconds before it ends; none while it's hidden.
  const code = createProjection(async (): Promise<{ link?: string; ends?: number }> => {
    if (!shown()) return { link: undefined, ends: undefined }
    const { link, expires_in } = await json<{ link: string; expires_in: number }>("sign-in_phone_code")
    const to = new URL(link)
    if (props.to) to.searchParams.set("callbackURL", props.to)
    return { link: to.href, ends: Date.now() + expires_in * 1000 }
  })
  // Covers it again and makes no new one; the one shown still ends in its two minutes.
  const hide = () => setShown(false)
  const show = () => {
    before = new Set(theirs().map((browser) => browser.id))
    setShown(true)
  }
  if (props.open) queueMicrotask(show)

  const theirs = () => mine.devices.filter((device) => device.kind === "browser" && device.from === here().device)
  // The browser this device's code signed in since it was shown, the newest if there are more.
  const signedIn = () => (before ? theirs().filter((browser) => !before!.has(browser.id)).toSorted((a, b) => b.added.localeCompare(a.added))[0] : undefined)
  createEffect(
    () => signedIn()?.id,
    (id) => {
      if (!id) return
      props.onDone?.(signedIn()!.name)
    },
  )
  createEffect(
    () => (signedIn() ? undefined : code.ends),
    (ends) => {
      if (!ends) return
      const renewing = setTimeout(() => refresh(code), Math.max(1, ends - Date.now() - 5000))
      return () => clearTimeout(renewing)
    },
  )
  const signOut = async () => {
    try {
      await call("sign-in_remove_device", { device: signedIn()!.id })
      before = undefined
      setShown(false)
      refresh(mine)
    } catch (error) {
      toast(error as Error)
    }
  }
  const left = (ends: number) => {
    const seconds = Math.max(0, Math.round((ends - now()) / 1000))
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
  }

  // Its tile and the words under it are there while the code is made, so what's under them doesn't move once it comes.
  const body = (made?: { link?: string; ends?: number }) => (
    <View style={look.shown}>
      <QrCode link={made?.link} label="A code that signs another device in as you" covered={!shown()} onShow={show} />
      <View style={look.under}>
        <Text style={look.grey}>Scan it with {props.scanner ?? "the new device"}'s camera</Text>
        <Show
          when={shown()}
          fallback={
            <View style={look.warning}>
              <View style={look.warns}>
                <Icon name="warning-circle" />
              </View>
              <Text style={look.words}>Anyone who scans this code is signed in as you. Show it only to your own device.</Text>
            </View>
          }
        >
          <Text style={look.grey}>{made?.ends ? `New code in ${left(made.ends)}` : "\u00a0"}</Text>
          <Button variant="ghost" onPress={hide}>
            <Icon name="eye-slash" along />
            Hide Code
          </Button>
        </Show>
      </View>
    </View>
  )

  return (
    <Show
      when={signedIn()}
      fallback={
        // Where the code would be: its tile as it was before Show Code, and under it what's wrong with Try Again.
        <Errored
          fallback={(error, reset) => (
            <View style={look.shown}>
              <QrCode label="A code that signs another device in as you" covered onShow={reset} />
              <Problem heading="Can't make a code" text={error() as Error} action={<Button onPress={reset}>Try Again</Button>} />
            </View>
          )}
        >
          {/* Made as it's shown, so its tile is there with a spinner as Show Code is pressed, where a Loading made earlier keeps what's there until the code comes. */}
          <Show when={shown()} fallback={body()}>
            <Loading fallback={body()}>{body(code)}</Loading>
          </Show>
        </Errored>
      }
    >
      {(browser) => (
        <View style={look.shown}>
          <View style={look.done}>
            <Icon name="check" />
          </View>
          <View style={look.said}>
            <Text style={look.heading}>{browser().name} is signed in</Text>
            <Text style={look.grey}>Signed in as you just now. Its Vault stays locked until your passkey unlocks it there.</Text>
          </View>
          <List>
            <Row heading="Not You? Sign It Out" destructive chevron={false} onPress={signOut} />
          </List>
        </View>
      )}
    </Show>
  )
}
