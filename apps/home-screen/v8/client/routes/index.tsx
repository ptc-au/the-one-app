// Home Screen route: renders the owner's pages of apps and widgets; the full gesture/pager/onboarding launcher in
// `apps/home-screen/client/` is already Solid 2.0 + `ui` and moves beside this route at cutover.
import { createMemo, For, Show } from "solid-js";
import type { RouteSectionProps } from "one";
import { Empty, Errored, Image, List, Loading, open, Row, Screen, Section, Spinner, styles, tokens } from "ui";
import { pages } from "../../server/index.ts";

export const category = "launcher";
export const description = "Your Home Screen: your pages of apps and widgets, everyone's and your groups'";

const look = styles({
  icon: { width: tokens.grid[7], height: tokens.grid[7], borderRadius: tokens.radius.icon },
});

export default function HomeIndex(_props: RouteSectionProps) {
  const data = createMemo(() => pages({}));
  return (
    <Errored heading="Home Screen didn't open">
      <Loading fallback={<Screen heading="Home Screen"><Spinner delay /></Screen>}>
        <Screen heading="Home Screen">
          <Show when={data()?.pages.length} fallback={<Empty>No apps on your Home Screen yet.</Empty>}>
            <For each={data()!.pages}>
              {(page, i) => (
                <Section heading={`Page ${i() + 1}`}>
                  <List>
                    <For each={page.items}>
                      {(item) =>
                        "entrypoint" in item ? (
                          <Row
                            start={<Show when={item.icon}>{(src) => <Image src={src()} alt="" style={look.icon} />}</Show>}
                            heading={item.name}
                            onPress={() => open(item.entrypoint, item.subject ? { subject: item.subject } : undefined)}
                          />
                        ) : (
                          <Row heading={item.name} text={item.size} />
                        )
                      }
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
