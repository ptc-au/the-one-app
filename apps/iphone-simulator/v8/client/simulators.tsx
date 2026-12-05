// iPhone Simulator: your simulators on every Mac, and one of them live, to use as an iPhone, start, stop or remove.
import { action, createMemo, createSignal, Match, refresh, Show, Switch } from "solid-js";
import { Button, confirm, Empty, Errored, List, LiveScreen, Loading, Menu, navigate, Problem, Row, Screen, since, Spinner, Split, Status, Steps, toast } from "ui";
import { list, remove, screen, start, stop } from "../server/index.ts";

type State = "stopped" | "starting" | "running" | "stopping" | "removing" | "gone";

interface Simulator {
  readonly name: string;
  readonly description: string | null;
  readonly state: State;
  readonly step: string | null;
  readonly why: string | null;
  readonly machine: string | null;
  readonly last_used: number;
}

const SAYS: Record<State, string> = { stopped: "Stopped", starting: "Starting", running: "Running", stopping: "Stopping", removing: "Removing", gone: "Gone from Xcode" };
// What an simulator's row says of its state.
const says = (e: Simulator) => (e.state === "stopped" && e.why ? "Couldn't start" : SAYS[e.state]);
// What its menu offers in each state: none while it's being removed.
const ACTIONS: Record<State, ("start" | "stop" | "remove")[]> = { stopped: ["start", "remove"], starting: ["stop", "remove"], running: ["stop", "remove"], stopping: ["remove"], removing: [], gone: ["remove"] };

const open = (simulator?: string) => navigate(simulator ? "iphone-simulator_simulator" : "iphone-simulator_index", simulator ? { simulator } : {});

function Detail(props: { simulator: Simulator; again: () => void }) {
  const e = () => props.simulator;
  const [busy, setBusy] = createSignal(false);
  const act = action(async function* (what: "start" | "stop" | "remove") {
    if (busy()) return;
    if (what === "remove" && !(await confirm({ heading: `Remove ${e().name}?`, text: "Its apps and everything on it go with it, for good.", action: "Remove", destructive: true }))) return;
    setBusy(true);
    try {
      await { start, stop, remove }[what]({ simulator: e().name });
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
          {(simulator) => <LiveScreen label={`${simulator}'s screen`} screen={(inputs) => screen({ simulator, ...inputs } as Parameters<typeof screen>[0])} />}
        </Match>
        <Match when={e().state === "starting"}>
          <Steps
            steps={["Starting iOS", "Connecting to its screen"]}
            at={e().step === "connecting" ? 1 : 0}
            text={e().step === "connecting" ? "The first time takes a few seconds more." : undefined}
          />
        </Match>
        <Match when={e().state === "stopping"}>
          <Status heading="Stopping…" />
        </Match>
        <Match when={e().state === "removing"}>
          <Status heading="Removing…" />
        </Match>
        <Match when={e().state === "gone"}>
          <Problem warn heading="Gone from Xcode" text="It was deleted outside this app." action={<Button loading={busy()} onPress={() => act("remove")}>Remove</Button>} />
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

/** The list of simulators, with the one named open beside it. */
export function Simulators(props: { opened?: string }) {
  const answer = createMemo(() => list({}));
  const simulators = () => answer().simulators as readonly Simulator[];
  const opened = () => simulators().find((e) => e.name === props.opened);
  return (
    <Errored heading="Can't show your simulators" screen={{ heading: "iPhone Simulator" }}>
      <Loading fallback={<Spinner delay />}>
        <Split
          open={!!opened()}
          onClose={() => open()}
          pick="Pick a simulator to use it."
          detail={
            <Show when={opened()}>
              <Detail simulator={opened()!} again={() => refresh(answer)} />
            </Show>
          }
        >
          <Screen heading="iPhone Simulator">
            <Show when={simulators().length} fallback={<Empty>No simulators. Your agents create them as they need them.</Empty>}>
              <List each={simulators()} keyed={(e) => e.name}>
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
