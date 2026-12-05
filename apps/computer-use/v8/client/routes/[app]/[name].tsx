import type { RouteSectionProps } from "one";
import ComputerUse from "../../screens.tsx";

export const tool = "screen";
export const description = "One screen you can use, by the app it's from and its name: Computer Use's screen of it, live, with its last use. At /computer-use/containers/desktop.";
export const args = {
  type: "object",
  required: ["app", "name"],
  properties: { app: { type: "string", description: "The app it's from, as `screens` says it" }, name: { type: "string", description: "Its name" } },
} as const;

export default function OneScreen(props: RouteSectionProps<typeof args>) {
  return <ComputerUse open={`${props.params.app}/${props.params.name}`} />;
}
