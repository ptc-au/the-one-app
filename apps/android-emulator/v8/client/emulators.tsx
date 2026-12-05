// Android Emulator: your emulators on every machine, and one of them live, to use as a phone, start, stop or remove.
import { action, createMemo, createSignal, Match, refresh, Show, Switch } from "solid-js";
import { Button, confirm, Empty, Errored, List, LiveScreen, Loading, Menu, navigate, Problem, Row, Screen, since, Spinner, Split, Status, Steps, toast } from "ui";
import { list, remove, screen, start, stop_ } from "../server/index.ts";

type State = "stopped" | "starting" | "running" | "stopping" | "removing";

interface Emulator {
  readonly name: string;
  readonly description: string | null;
  readonly state: State;
  readonly step: string | null;
  readonly why: string | null;
  readonly machine: string | null;
  readonly last_used: number;
}

const SAYS: Record<State, string> = { stopped: "Stopped", starting: "Starting", running: "Running", stopping: "Stopping", removing: "Removing" };
// What an emulator's row says of its state.
const says = (e: Emulator) => (e.state === "stopped" && e.why ? "Couldn't start" : SAYS[e.state]);
// What its menu offers in each state: none while it's being removed.
const ACTIONS: Record<State, ("start" | "stop" | "remove")[]> = { stopped: ["start", "remove"], starting: ["stop", "remove"], running: ["stop", "remove"], stopping: ["remove"], removing: [] };

const open = (emulator?: string) => navigate(emulator ? "android-emulator_emulator" : "android-emulator_index", emulator ? { emulator } : {});

function Detail(props: { emulator: Emulator; again: () => void }) {
  const e = () => props.emulator;
  const [busy, setBusy] = createSignal(false);
  const act = action(async function* (what: "start" | "stop" | "remove") {
    if (busy()) return;
    if (what === "remove" && !(await confirm({ heading: `Remove ${e().name}?`, text: "Its apps and everything on it go with it, for good.", action: "Remove", destructive: true }))) return;
    setBusy(true);
    try {
      await { start, stop: stop_, remove }[what]({ emulator: e().name });
      if (what === "remove") open();
    } catch (error) {
      // A start that fails says why where it would have shown, as the problem it's stopped with.
      if (what !== "start") toast(error as Error);
    } finally {
      setBusy(false);
    }
    yield;
    props.again();
  });
  const actions = () => ACTIONS[e().state];
  return (
    <Screen
      heading={e().name}
      back
      onBack={() => open()}
      action={
        <Show when={actions().length}>
          <Menu.Root onSelect={(value) => act(value as "start" | "stop" | "remove")}>
            <Menu.Trigger aria-label={`More for ${e().name}`} />
            <Menu.Positioner>
              <Menu.Content>
                <Show when={actions().includes("start")}>
                  <Menu.Item value="start">Start</Menu.Item>
                </Show>
                <Show when={actions().includes("stop")}>
                  <Menu.Item value="stop">Stop</Menu.Item>
                </Show>
                <Show when={actions().length > 1}>
                  <Menu.Separator />
                </Show>
                <Menu.Item value="remove" destructive>
                  Remove
                </Menu.Item>
              </Menu.Content>
            </Menu.Positioner>
          </Menu.Root>
        </Show>
      }
    >
      <Switch>
        <Match when={e().state === "running" && e().name} keyed>
          {(emulator) => <LiveScreen label={`${emulator}'s screen`} screen={(inputs) => screen({ emulator, ...inputs } as Parameters<typeof screen>[0])} />}
        </Match>
        <Match when={e().state === "starting"}>
          <Steps
            steps={["Getting the emulator ready", "Starting Android"]}
            at={e().step === "booting" ? 1 : 0}
            text={e().step === "booting" ? undefined : "The first time on a machine takes a few minutes."}
          />
        </Match>
        <Match when={e().state === "stopping"}>
          <Status heading="Stopping…" text="It saves where it was, to carry on from there." />
        </Match>
        <Match when={e().state === "removing"}>
          <Status heading="Removing…" />
        </Match>
        <Match when={e().why}>
          <Problem heading={`Couldn't start ${e().name}`} text={e().why} action={<Button loading={busy()} onPress={() => act("start")}>Try Again</Button>} />
        </Match>
        <Match when={e().state === "stopped"}>
          <Empty action={<Button loading={busy()} onPress={() => act("start")}>Start</Button>}>Stopped.</Empty>
        </Match>
      </Switch>
    </Screen>
  );
}

/** The list of emulators, with the one named open beside it. */
export function Emulators(props: { opened?: string }) {
  const answer = createMemo(() => list({}));
  const emulators = () => answer().emulators as readonly Emulator[];
  const opened = () => emulators().find((e) => e.name === props.opened);
  return (
    <Errored heading="Can't show your emulators" screen={{ heading: "Android Emulator" }}>
      <Loading fallback={<Spinner delay />}>
        <Split
          open={!!opened()}
          onClose={() => open()}
          pick="Pick an emulator to use it."
          detail={
            <Show when={opened()}>
              <Detail emulator={opened()!} again={() => refresh(answer)} />
            </Show>
          }
        >
          <Screen heading="Android Emulator">
            <Show when={emulators().length} fallback={<Empty>No emulators. Your agents create them as they need them.</Empty>}>
              <List each={emulators()} keyed={(e) => e.name}>
                {(e) => (
                  <Row
                    heading={e().name}
                    text={[e().description, says(e()), e().machine, e().last_used && `used ${since(e().last_used)}`].filter(Boolean).join(" · ")}
                    current={props.opened === e().name}
                    onPress={() => open(e().name)}
                  />
                )}
              </List>
            </Show>
          </Screen>
        </Split>
      </Loading>
    </Errored>
  );
}
