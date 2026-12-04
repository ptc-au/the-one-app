// Wake-ups, on a computer's or a server's page in Settings: the events its person subscribed it to, each waking an
// agent there (`one events subscribe --device`), with what's woken but never its address, and one switch that turns
// them all off and on again. Only the device's person adds or changes one, on the device itself.
import { createProjection, For, refresh, Show } from "solid-js"
import { call, changed, Errored, List, Loading, Row, Spinner, Switch, toast } from "ui"

/** What `settings_wake_ups` answers. */
interface WakeUps {
  off: boolean
  subscriptions: { name: string; arguments?: Record<string, unknown>; for?: string | null; to: string }[]
}

export default function WakeUpsGroup(props: { device: string }) {
  // A device that doesn't answer (asleep, a build from before, a phone) has none to show.
  const answer = createProjection(async (): Promise<WakeUps> => {
    try {
      return JSON.parse(await call("settings_wake_ups", { device: props.device }))
    } catch {
      return { off: false, subscriptions: [] }
    }
  })
  const wakeUps = () => answer
  changed(() => refresh(answer))
  const flip = async (on: boolean) => {
    await call("settings_switch_wake_ups", { device: props.device, off: !on }).catch(toast)
    refresh(answer)
  }
  const filter = (each: WakeUps["subscriptions"][number]) =>
    [each.for, ...Object.entries(each.arguments ?? {}).map(([key, value]) => `${key} ${String(value)}`)].filter(Boolean).join(", ")
  return (
    <Errored heading="Can't list its wake-ups">
      <Loading fallback={<Spinner delay />}>
        <Show when={wakeUps().subscriptions.length > 0}>
          <List>
            <Row
              heading="Wake-Ups"
              text="Events wake an agent on this device. They're set on the device itself."
              end={<Switch aria-label="Wake-Ups" value={!wakeUps().off} onValueChange={flip} />}
            />
            <For each={wakeUps().subscriptions}>
              {(each) => <Row heading={each.name} text={[filter(each), `Wakes ${each.to}`].filter(Boolean).join(" · ")} />}
            </For>
          </List>
        </Show>
      </Loading>
    </Errored>
  )
}
