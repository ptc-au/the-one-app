import type { RouteSectionProps } from "one";
import ChromeProfile from "../profile.tsx";

export const description = "A profile of your person's: its browser, which they sign in on, then Save, and renaming and deleting it";
export const args = {
  type: "object",
  required: ["profile"],
  properties: { profile: { type: "string", description: "the profile, by its name, like Personal or Work" } },
} as const;

export default function Profile(props: RouteSectionProps<typeof args>) {
  return <ChromeProfile item={props.params.profile} />;
}
