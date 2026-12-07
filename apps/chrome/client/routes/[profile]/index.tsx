import { createSignal } from "solid-js";
import type { RouteSectionProps } from "one";
import { leave, navigate } from "ui";
import ChromeProfile from "../../profile.tsx";

export const tool = "profiles";
export const description = "A profile of your person's: its browser, which they sign in on, then Save, and renaming and deleting it";
export const args = {
  type: "object",
  required: ["profile"],
  properties: { profile: { type: "string", description: "the profile, by its name, like Personal or Work" } },
} as const;

// The profile on its own, as the Vault draws it beside its list: its sheet is this screen's, and renaming or deleting it
// goes to its new name or back.
export default function Profile(props: RouteSectionProps<typeof args>) {
  const [sheet, sheeted] = createSignal<string>();
  return (
    <ChromeProfile
      item={props.params.profile}
      sheet={sheet()}
      sheeted={sheeted}
      open={(name) => navigate(`/${encodeURIComponent(name)}`, {}, { replace: true })}
      close={leave}
    />
  );
}
