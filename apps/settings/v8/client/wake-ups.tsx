// Wake-ups group on a device's page in Settings: lists events that wake an agent on that device, with one master switch.
import { action, createProjection, For, refresh, Show } from "solid-js";
import { changed, Errored, List, Loading, Row, Spinner, Switch, toast } from "ui";
import { switch_wake_ups, wake_ups } from "../server/index.ts";

export default function WakeUpsGroup(props: { device: string }) {
  const answer = createProjection(async () => {
    try {
      return await wake_ups({ device: props.device });
    } catch {
      return { off: false, subscriptions: [] };
    }
  });
  changed(() => refresh(answer));

  const flip = action(async function* (on: boolean) {
    try {
      await switch_wake_ups({ device: props.device, off: !on });
      yield;
      refresh(answer);
    } catch (error) {
      toast(error as Error);
    }
  });

  const filter = (each: { readonly for?: string | null; readonly arguments?: Record<string, unknown> }) =>
    [each.for, ...Object.entries(each.arguments ?? {}).map(([k, v]) => `${k} ${String(v)}`)].filter(Boolean).join(", ");

  return (
    <Errored heading="Can't list its wake-ups">
      <Loading fallback={<Spinner delay />}>
        <Show when={answer.subscriptions.length > 0}>
          <List>
            <Row
              heading="Wake-Ups"
              text="Events wake an agent on this device. They're set on the device itself."
              end={<Switch aria-label="Wake-Ups" value={!answer.off} onValueChange={(on) => flip(on)} />}
            />
            <For each={answer.subscriptions}>
              {(each) => <Row heading={each.name} text={[filter(each), `Wakes ${each.to}`].filter(Boolean).join(" · ")} />}
            </For>
          </List>
        </Show>
      </Loading>
    </Errored>
  );
}
