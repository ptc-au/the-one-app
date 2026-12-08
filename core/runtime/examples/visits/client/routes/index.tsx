import { action, createOptimisticStore, createSignal, refresh } from "solid-js";
import { Button, Checkbox, Empty, Field, Input, List, navigate, Row, Screen } from "ui";
import { add, list, set_done } from "../../server/index.ts";

export const entrypoint = true;
export const description = "Log site visits and tick them off";

export default function Visits() {
  const [site, setSite] = createSignal("");
  const [shown, setShown] = createOptimisticStore(() => list({}), { visits: [] as { id: string; site: string; notes: string; done: boolean }[] });

  const create = action(async function* (text: string) {
    setShown((state) => {
      state.visits = [{ id: `visit_${crypto.randomUUID()}`, site: text, notes: "", done: false }, ...state.visits];
    });
    setSite("");
    await add({ site: text });
    yield;
    refresh(shown);
  });

  const tick = action(async function* (id: string, done: boolean) {
    setShown((state) => {
      for (const visit of state.visits) if (visit.id === id) visit.done = done;
    });
    await set_done({ id, done });
    yield;
    refresh(shown);
  });

  return (
    <Screen heading="Site Visits">
      <Field label="New visit">
        <Input value={site()} placeholder="Where are you going?" onChangeText={setSite} onSubmitEditing={() => site().trim() && void create(site().trim())} />
      </Field>
      <Button disabled={!site().trim()} onPress={() => void create(site().trim())}>Add Visit</Button>
      <List each={shown.visits} keyed={(visit) => visit.id}>
        {(visit) => (
          <Row
            control={<Checkbox value={visit().done} onValueChange={(done) => void tick(visit().id, done)} aria-label={visit().site} />}
            heading={visit().site}
            text={visit().notes}
            onPress={() => navigate(`/${visit().id}`)}
          />
        )}
      </List>
      {shown.visits.length === 0 && <Empty>No visits yet.</Empty>}
    </Screen>
  );
}
