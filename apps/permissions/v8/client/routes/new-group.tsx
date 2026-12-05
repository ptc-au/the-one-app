// People & Groups, as Settings draws it (Sign In's), with New Group over it, filled in from what it was given, which is
// never made until its person makes it. Where it goes from there is People & Groups, in Settings.
import type { RouteSectionProps } from "one";
import { createMemo, Show } from "solid-js";
import { component, ListStyle, Loading, open, Spinner } from "ui";

export const description = "People & Groups with a New Group form over it, filled in with the name given: nothing is made until its person makes it";
export const args = {
  type: "object",
  properties: { name: { type: "string", description: "What the group is called, as people write it: The Smiths" } },
} as const;

/** Goes to the screen of People & Groups `inputs` says, in Settings. */
const show = (inputs: object = {}) =>
  void open(
    `settings#section&${new URLSearchParams(Object.entries({ app: "sign-in", section: "people", ...inputs }).filter((pair): pair is [string, string] => typeof pair[1] === "string"))}`,
  );

export default function NewGroup(props: RouteSectionProps<typeof args>) {
  const People = createMemo(() => component("sign-in", "people").then((module) => module.default));
  return (
    <ListStyle value="insetGrouped">
      <Loading fallback={<Spinner delay />}>
        <Show when={People()} keyed>
          {(People) => <People inputs={{ form: "new-group", name: props.params.name }} show={show} />}
        </Show>
      </Loading>
    </ListStyle>
  );
}
