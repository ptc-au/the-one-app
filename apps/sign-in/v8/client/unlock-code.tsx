// Unlock with a QR code: this device asks for its person's key (`encryption_ask`) and shows a code a device of theirs
// where the Vault is unlocked scans (Unlock, in Devices), which hands it the key, encrypted to this device's own. It
// says so once this device holds it. Beside Unlock with Passkey wherever a passkey is asked for: the Vault's, and
// onboarding's Unlock Your Vault (`component("sign-in", "unlock-code")`).
import { createEffect, createMemo, createProjection, onCleanup, refresh, Show } from "solid-js"
import { call, client, Errored, Loading, QrCode, styles, Text, tokens, View, visible } from "ui"

const look = styles({
  shown: { alignSelf: "stretch", alignItems: "center", gap: tokens.grid[3], textAlign: "center" },
  said: { gap: tokens.grid[1], alignItems: "center" },
  grey: { color: tokens.colour.secondaryLabel, font: tokens.type.small },
})

/** How often it asks whether the key has come: nothing says when another device hands it over. */
const ASKED_AGAIN = 3000

/// `<UnlockCode onDone={close} />`: this device's code for a device of its person's to hand it their key, `onDone`
/// told once it holds it.
export default function UnlockCode(props: { onDone?: () => void }) {
  const here = createMemo(() => client())
  const asked = createProjection(async () => {
    await call("encryption_ask", {})
    return { link: `${here().network}/settings/sign-in/devices?unlock=${here().device}` }
  })
  const held = createProjection(() => call("encryption_key", {}).then((answer) => ({ holds: !!JSON.parse(answer).slot })))
  const asking = setInterval(() => visible() && refresh(held), ASKED_AGAIN)
  onCleanup(() => clearInterval(asking))
  createEffect(
    () => held.holds,
    (holds) => void (holds && props.onDone?.()),
  )
  const where = () => (/^macos/.test(here().target ?? "") ? "Mac" : /^(ios|android)/.test(here().target ?? "") ? "phone" : "device")
  const label = "A code a device where your Vault is unlocked scans to unlock it here"
  // The code's own tile and the words under it are there from the start, so the sheet doesn't grow once the code is made.
  const shown = (link?: string) => (
    <View style={look.shown}>
      <QrCode link={link} label={label} />
      <View style={look.said}>
        <Text>Scan with a phone where your Vault is unlocked</Text>
        <Text style={look.grey}>It hands this {where()} your key. Nothing to type.</Text>
      </View>
    </View>
  )
  return (
    <Errored heading="Can't make a code">
      <Loading fallback={shown()}>
        <Show
          when={!held.holds}
          fallback={
            <View style={look.said}>
              <Text>Your Vault is unlocked on this {where()}.</Text>
            </View>
          }
        >
          {shown(asked.link)}
        </Show>
      </Loading>
    </Errored>
  )
}
