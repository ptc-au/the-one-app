// Notifications, as Settings draws it: whether this phone or browser is woken by them, and each app that has told you
// something, which you hear from or not.
import { createOptimisticStore, refresh, Show } from "solid-js"
import { call, changed, client, Empty, Errored, List, Loading, mutation, Row, Screen, Section, Spinner, Switch } from "ui"
import { type Push, PushState } from "./push.tsx"

/** An app that has told its person something, as `notifications_apps` answers it. */
interface App {
  app: string
  name: string
  allowed: boolean
}

const [stateAnswer, setState] = createOptimisticStore(async (): Promise<{ apps: App[]; push?: Push; settings: boolean }> => {
  const [apps, { push, settings }]: [App[], { push?: Push; settings?: boolean }] = await Promise.all([call("notifications_apps").then((text) => JSON.parse(text).apps), client()])
  return { apps, push, settings: settings === true }
}, null)
const state = () => stateAnswer
changed(() => refresh(stateAnswer))

/// A switch shows at once, and goes back if the server can't take it.
const allow = mutation({
  guess: (app: string, allow: boolean) => setState((state) => void (state.apps.find((one) => one.app === app)!.allowed = allow)),
  write: (app, allow) => call("notifications_allow", { app, allow }),
  refresh: stateAnswer,
})

export default function NotificationSettings() {
  return (
    <Screen heading="Notifications" back>
      <Errored heading="Can't show your notifications">
        <Loading fallback={<Spinner delay />}>
          <Show when={state().push}>{(push) => <PushState push={push()} settings={state().settings} again={() => refresh(stateAnswer)} />}</Show>
          <Section heading="Allow Notifications">
            <Show when={state().apps.length} fallback={<Empty>No app has told you anything yet.</Empty>}>
              <List each={state().apps} keyed={(app) => app.app}>
                {(app) => <Row heading={app().name} end={<Switch aria-label={app().name} value={app().allowed} onValueChange={(on) => allow(app().app, on)} />} />}
              </List>
            </Show>
          </Section>
        </Loading>
      </Errored>
    </Screen>
  )
}
