// Holds Your Key, on a device's page in Settings: whether that device holds its person's key, which it's given only
// by their passkey, with Unlock with Passkey there. One that holds it is switched off here, as `revoke` does.
import { createProjection, refresh, Show } from "solid-js";
import { changed, Errored, List, Loading, Row, Spinner, Switch, toast } from "ui";
import { key, revoke } from "../server/index.ts";

export default function HoldsYourKey(props: { device: string }) {
  const held = createProjection(async (): Promise<{ holds: boolean }> => ({
    holds: (await key({ device: props.device })).devices.some((one) => one.device === props.device),
  }));
  changed(() => refresh(held));
  const take = async () => {
    await revoke({ device: props.device }).catch(toast);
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
