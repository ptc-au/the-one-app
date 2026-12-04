// Updates, Software Update's section of Settings: whether this device's One App has a newer build ready, with Update.
// An app's update is its page's in Settings; the network's servers' is at the top of Servers (Devices).
import { createProjection, createSignal, refresh, Show } from "solid-js"
import { Button, call, changed, client, Errored, List, Loading, Row, Screen, Spinner, toast } from "ui"

/** What `builds` answers that Updates shows. */
interface Builds {
  devices: { device: string; build?: string; target?: string }[]
  latest: Record<string, { build: string }>
}

const builds = (subject?: string) => call("builds", {}, { subject }).then((text) => JSON.parse(text) as Builds)

/// Whether this device is behind: the newest build for its kind of device, of its own and of the network's, isn't the one it runs.
const updates = createProjection(async () => {
  const [mine, network, here] = await Promise.all([builds(), builds("network").catch(() => undefined) /* whoever isn't one of the network's owners isn't let read its builds */, client()])
  const latest = { ...network?.latest, ...mine.latest }
  const target = mine.devices.find((device) => device.device === here.device)?.target
  const newest = target && latest[`one/${target}`]?.build
  return { behind: !!newest && newest !== here.build }
})
changed(() => refresh(updates))

export default function Updates() {
  const [working, setWorking] = createSignal(false)
  const update = async () => {
    setWorking(true)
    try {
      toast((await client({ update: true })).message)
    } catch (error) {
      toast(error as Error)
    } finally {
      refresh(updates)
      setWorking(false)
    }
  }
  return (
    <Screen heading="Updates" back>
      <Errored heading="Can't show what's waiting to update">
        <Loading fallback={<Spinner delay />}>
          <List>
            <Row
              heading="This Device"
              text={updates.behind ? "Update ready" : "Up to date"}
              action={<Show when={updates.behind}><Button variant="outline" loading={working()} onPress={update}>Update</Button></Show>}
            />
          </List>
        </Loading>
      </Errored>
    </Screen>
  )
}
