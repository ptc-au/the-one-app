import type { RouteSectionProps } from "one";
import { Simulators } from "../simulators.tsx";

export const description = "One simulator, as `list` gives it, with its screen beside the list, live where it runs: /iphone-simulator/iphone-1";
export const args = { type: "object", required: ["simulator"], properties: { simulator: { type: "string", description: "the simulator, by its name" } } } as const;

export default function Simulator(props: RouteSectionProps<typeof args>) {
  return <Simulators opened={props.params.simulator} />;
}
