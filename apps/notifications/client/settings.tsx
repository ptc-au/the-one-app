// Notifications, as Settings draws it: whether this phone or browser is woken by them, and each app that has told you
// something, which you hear from or not.
import { createOptimisticStore, createProjection, refresh, Show } from "solid-js";
import { changed, client, Empty, Errored, List, Loading, mutation, Row, Screen, Section, Spinner, Switch } from "ui";
import { allow as allowApp, apps as fetchApps } from "../server/index.ts";
import { type Push, PushState } from "./push.tsx";

const [state, setState] = createOptimisticStore(async () => {
  const [{ apps }, { push, settings }] = await Promise.all([fetchApps({}), client()]);
  return { apps: apps.map((one) => ({ ...one })), push: push as Push | undefined, settings: settings === true };
}, { apps: [], push: undefined, settings: false });
changed(() => refresh(state));

/// A switch shows at once, and goes back if the server can't take it.
const allow = mutation({
  guess: (app: string, on: boolean) => setState((now) => void (now.apps.find((one) => one.app === app)!.allowed = on)),
  write: (app: string, on: boolean) => allowApp({ app, allow: on }),
  refresh: state,
});

export default function NotificationSettings() {
  return (
    <Screen heading="Notifications" back>
      <Errored heading="Can't show your notifications">
        <Loading fallback={<Spinner delay />}>
          <Show when={state.push}>{(push) => <PushState push={push()} settings={state.settings} again={() => refresh(state)} />}</Show>
          <Section heading="Allow Notifications">
            <Show when={state.apps.length} fallback={<Empty>No app has told you anything yet.</Empty>}>
              <List each={state.apps} keyed={(app) => app.app}>
                {(app) => <Row heading={app().name} end={<Switch aria-label={app().name} value={app().allowed} onValueChange={(on) => allow(app().app, on)} />} />}
              </List>
            </Show>
          </Section>
        </Loading>
      </Errored>
    </Screen>
  );
}
