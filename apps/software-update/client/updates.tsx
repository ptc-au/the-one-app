// Updates, Software Update's section of Settings: whether this device's One App has a newer build ready, with Update.
import { action, createProjection, createSignal, refresh, Show } from "solid-js";
import { Button, call, changed, client, Errored, List, Loading, Row, Screen, Spinner, toast } from "ui";

interface Builds {
  readonly devices: readonly { readonly device: string; readonly build?: string; readonly target?: string }[];
  readonly latest: Readonly<Record<string, { readonly build: string }>>;
}

const builds = (subject?: string) => call("builds", {}, { subject }).then((text) => JSON.parse(text) as Builds);

const updates = createProjection(async () => {
  const [mine, network, here] = await Promise.all([builds(), builds("network").catch(() => undefined), client()]);
  const latest = { ...network?.latest, ...mine.latest };
  const target = mine.devices.find((d) => d.device === here.device)?.target;
  const newest = target && latest[`one/${target}`]?.build;
  return { behind: !!newest && newest !== here.build };
});
changed(() => refresh(updates));

export default function Updates() {
  const [working, setWorking] = createSignal(false);
  const update = action(async function* () {
    setWorking(true);
    try {
      toast((await client({ update: true })).message);
      yield;
      refresh(updates);
    } catch (error) {
      toast(error as Error);
    } finally {
      setWorking(false);
    }
  });
  return (
    <Screen heading="Updates" back>
      <Errored heading="Can't show what's waiting to update">
        <Loading fallback={<Spinner delay />}>
          <List>
            <Row
              heading="This Device"
              text={updates.behind ? "Update ready" : "Up to date"}
              action={<Show when={updates.behind}><Button variant="outline" loading={working()} onPress={() => update()}>Update</Button></Show>}
            />
          </List>
        </Loading>
      </Errored>
    </Screen>
  );
}
