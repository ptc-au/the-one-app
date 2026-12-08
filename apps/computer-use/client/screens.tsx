// Computer Use: the screens your agents can use, and one of them as it is now, with who last used it and for what.
import { createProjection, refresh, Show } from "solid-js"
import { call, changed, Empty, Errored, List, LiveScreen, Loading, navigate, Row, Screen, Section, since, Spinner, Split } from "ui"
import { screens as listScreens } from "../server/index.ts"

/** A screen agents can use, as `computer-use_screens` answers it. */
interface AgentScreen {
  app: string
  name: string
  description: string
  width: number
  height: number
  used?: { doing?: string; by?: string; at: number }
}

const address = (screen: AgentScreen) => `${screen.app}/${screen.name}`
const name = (who?: string) => who?.split("/").pop()
const usage = (used: AgentScreen["used"]) => (used ? `${used.doing ?? "Used"} · ${since(used.at)}` : "Not used yet")

/// Opens a screen by its app and name, as a step Back goes back from, or the list alone.
function setOpen(screen?: string) {
  if (!screen) return navigate("/")
  const [app, ...name] = screen.split("/")
  navigate(`/${encodeURIComponent(app!)}/${encodeURIComponent(name.join("/"))}`)
}

function Detail(props: { screen: AgentScreen }) {
  const s = () => props.screen
  return (
    <Screen heading={s().name} back onBack={() => setOpen()}>
      <Show when={address(s())} keyed>
        {(screen) => (
          <LiveScreen
            label={`${s().name} as it is now`}
            watch
            screen={({ action, ...inputs }) => call(action === "stream" ? "computer-use_stream" : "computer-use_screenshot", { screen, ...inputs })}
          />
        )}
      </Show>
      <Section heading="Last Used">
        <List>
          <Row heading={s().used?.doing ?? "Not used yet"} text={s().used ? `${s().used!.by ? `${name(s().used!.by)}'s agent` : "An agent"} · ${since(s().used!.at)}` : undefined} />
        </List>
      </Section>
      <Section heading="Screen">
        <List>
          <Row heading={s().description} text={`${s().width} × ${s().height}`} />
        </List>
      </Section>
    </Screen>
  )
}

const screensAnswer = createProjection(async () => (await listScreens({})) as { screens: AgentScreen[] })
const screens = () => screensAnswer.screens
changed(() => refresh(screensAnswer))

/// The screens, and the one open beside the list, by its app and name (`containers/desktop`).
export function Screens(props: { open?: string }) {
  const open = () => props.open
  const opened = () => screens().find((screen) => address(screen) === open())
  return (
    <Show
      when={screens().length}
      fallback={
        <Screen heading="Computer Use">
          <Empty>No screens. Your agents' desktops show here once they make one.</Empty>
        </Screen>
      }
    >
      <Split open={!!opened()} onClose={() => setOpen()} pick="Pick a screen to watch it." detail={<Show when={opened()}><Detail screen={opened()!} /></Show>}>
        <Screen heading="Computer Use">
          <List each={screens()} keyed={address}>
            {(screen) => <Row heading={screen().name} text={usage(screen().used)} current={open() === address(screen())} onPress={() => setOpen(address(screen()))} />}
          </List>
        </Screen>
      </Split>
    </Show>
  )
}

export default function ComputerUse(props: { open?: string }) {
  return (
    <Errored heading="Can't show your screens" screen={{ heading: "Computer Use" }}>
      <Loading fallback={<Screen heading="Computer Use"><Spinner delay /></Screen>}>
        <Screens open={props.open} />
      </Loading>
    </Errored>
  )
}
