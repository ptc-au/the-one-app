// App Library route (`/home-screen/library`): every app that runs for you, grouped by category.
import { createMemo, For, Show } from "solid-js";
import type { RouteSectionProps } from "one";
import { Empty, Errored, Image, List, Loading, open, Row, Screen, Section, Spinner, styles, tokens } from "ui";
import { library } from "../../server/index.ts";

export const description = "Your App Library: every app that runs for you, yours, your groups' and everyone's, by category";

const look = styles({
  icon: { width: tokens.grid[7], height: tokens.grid[7], borderRadius: tokens.radius.icon },
});

export default function AppLibrary(_props: RouteSectionProps) {
  const data = createMemo(() => library({}));
  return (
    <Errored heading="Couldn't load App Library">
      <Loading fallback={<Screen heading="App Library"><Spinner delay /></Screen>}>
        <Screen heading="App Library">
          <Show when={data()?.library.length} fallback={<Empty>No apps installed.</Empty>}>
            <For each={data()!.library}>
              {(group) => (
                <Section heading={group.category}>
                  <List>
                    <For each={group.entrypoints}>
                      {(entry) => (
                        <Row
                          start={<Show when={entry.icon}>{(src) => <Image src={src()} alt="" style={look.icon} />}</Show>}
                          heading={entry.name}
                          onPress={() =>
                            entry.entrypoint
                              ? open(entry.entrypoint, entry.subject ? { subject: entry.subject } : undefined)
                              : open(`settings#app&name=${encodeURIComponent(entry.settings.name)}&for=${encodeURIComponent(entry.settings.for)}`)
                          }
                        />
                      )}
                    </For>
                  </List>
                </Section>
              )}
            </For>
          </Show>
        </Screen>
      </Loading>
    </Errored>
  );
}
