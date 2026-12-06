// Holds Your Key, on a device's page in Settings: whether that device holds its person's key, which it's given only
// by their passkey, with Unlock with Passkey there. One that holds it is switched off here, as `revoke` does.
import { createProjection, refresh, Show } from "solid-js";
import { call, changed, Errored, List, Loading, Row, Spinner, Switch, toast } from "ui";

export default function HoldsYourKey(props: { device: string }) {
  const held = createProjection(async (): Promise<{ holds: boolean }> => ({
    holds: (JSON.parse(await call("encryption_key", { device: props.device })) as { devices: { device: string }[] }).devices.some(
      (one) => one.device === props.device,
    ),
  }));
  changed(() => refresh(held));
  const take = async () => {
    await call("encryption_revoke", { device: props.device }).catch(toast);
    refresh(held);
  };
  return (
    <Errored heading="Can't say whether it holds your key">
      <Loading fallback={<Spinner delay />}>
        <Show when={held}>
          <List>
            <Row
              heading="Holds Your Key"
              text={held.holds ? "Opens what's encrypted for you on its own." : "Your passkey lets it hold your key: Unlock with Passkey, in its Vault."}
              end={<Switch aria-label="Holds Your Key" value={held.holds} disabled={!held.holds} onValueChange={take} />}
            />
          </List>
        </Show>
      </Loading>
    </Errored>
  );
}
