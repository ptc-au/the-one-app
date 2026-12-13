// Unlock this device, over the Home Screen each time it opens on a device that holds no copy of its person's key:
// Unlock with Passkey, or the same from another device of theirs that holds it, which is asked to (a notification
// there), and this closes by itself once the key has come. Not Now puts it away until the Home Screen opens again.
import { createEffect, createProjection, createSignal, onCleanup, refresh, Show } from "solid-js"
import { Alert, Button, call, changed, client, component, styles, Text, toast, tokens, View, visible } from "ui"

const look = styles({
  body: { alignItems: "center", gap: tokens.grid[2] },
  buttons: { alignSelf: "stretch", gap: tokens.grid[1] },
})

/// What `vault_security` says that this needs: whether this device holds the key, its own key, which devices of theirs do.
type Security = { readiness: string; device?: string | null; devices: { device: string; name: string }[] | null }
const unknown: Security = { readiness: "ready", devices: null }

/// "Mac", "iPhone", "PC": what this device says it is, for "Unlock this Mac".
const kind = (target?: string) => (/^macos/.test(target ?? "") ? "Mac" : /^windows/.test(target ?? "") ? "PC" : /^ios/.test(target ?? "") ? "iPhone" : /^android/.test(target ?? "") ? "phone" : "device")

export function UnlockSheet() {
  const security = createProjection(() => call("vault_security").then((text) => JSON.parse(text) as Security, () => unknown))
  const again = () => refresh(security)
  // What the passkey or another device hands over is stored by the network, which says it changed.
  onCleanup(changed(again))
  createEffect(visible, (shown) => void (shown && again()), { defer: true })

  const [locked, setLocked] = createSignal(false)
  const [others, setOthers] = createSignal<string[]>([])
  createEffect(
    () => [security.readiness === "device_lacks_key", (security.devices ?? []).map((one) => one.name)] as const,
    ([lacks, names]) => void (setLocked(lacks), setOthers(names)),
  )
  const [away, setAway] = createSignal(false)
  const [kindOf, setKind] = createSignal("device")
  client().then(({ target }) => setKind(kind(target)), () => {})

  const [starting, setStarting] = createSignal(false)
  const [told, setTold] = createSignal<string[]>([])
  const passkey = async () => {
    setStarting(true)
    try {
      // This device asks for the key first, so whoever the passkey is is read only once it's used.
      const [{ unlockWithPasskey }] = await Promise.all([component("sign-in", "with-passkey"), call("encryption_ask", {})])
      // Named, so the passkey hands the key to this device, not only to the servers waiting for it.
      await unlockWithPasskey(security.device ? { device: security.device } : {})
      again()
    } catch (error) {
      toast(error as Error)
    } finally {
      setStarting(false)
    }
  }
  // A tap of its own: it reaches their other device every time, as an automatic ask doesn't.
  const elsewhere = async () => {
    setStarting(true)
    try {
      const { holders } = JSON.parse(await call("encryption_ask", { notify: true })) as { holders: string[] }
      setTold(holders)
    } catch (error) {
      toast(error as Error)
    } finally {
      setStarting(false)
    }
  }
  const other = () => (others().length === 1 ? others()[0] : "another device")

  return (
    <Alert heading={`Unlock this ${kindOf()}`} text="Your apps need it to open your Vault." open={locked() && !away()} onClose={() => setAway(true)}>
      <View style={look.body}>
        <Show when={told().length}>
          <Text role="status">{`Tap Unlock on ${told().join(" or ")}.`}</Text>
        </Show>
        <View style={look.buttons}>
          <Button loading={starting()} onPress={passkey}>Unlock with Passkey</Button>
          <Show when={others().length}>
            <Button variant="ghost" disabled={starting()} onPress={elsewhere}>{`Use ${other()} instead`}</Button>
          </Show>
          <Button variant="ghost" onPress={() => setAway(true)}>Not Now</Button>
        </View>
      </View>
    </Alert>
  )
}
