import type { RouteSectionProps } from "one";
import { Emulators } from "../emulators.tsx";

export const description = "One emulator, as `list` gives it, with its screen beside the list, live where it runs: /android-emulator/pixel-1";
export const args = { type: "object", required: ["emulator"], properties: { emulator: { type: "string", description: "the emulator, by its name" } } } as const;

export default function Emulator(props: RouteSectionProps<typeof args>) {
  return <Emulators opened={props.params.emulator} />;
}
