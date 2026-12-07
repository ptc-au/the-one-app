import type { RouteSectionProps } from "one";
import { leave, navigate } from "ui";
import ChromeProfile from "../../profile.tsx";

export const tool = "rename_profile";
export const description = "A profile of your person's with its Rename form open, filled in with the name given: nothing is renamed until its person sends it";
export const args = {
  type: "object",
  required: ["profile", "name"],
  properties: {
    profile: { type: "string", description: "the profile, by its name, like Personal or Work" },
    name: { type: "string", description: "its new name, like Client" },
  },
} as const;

// The profile with its Rename sheet open over it, filled in: Close goes back to the profile, and renamed it's at its new name.
export default function RenameProfile(props: RouteSectionProps<typeof args>) {
  return (
    <ChromeProfile
      item={props.params.profile}
      sheet="rename"
      name={props.params.name}
      sheeted={() => leave()}
      open={(name) => navigate(`/${encodeURIComponent(name)}`, {}, { replace: true })}
      close={leave}
    />
  );
}
