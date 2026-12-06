import type { RouteSectionProps } from "one";
import { Simulators } from "../simulators.tsx";

export const entrypoint = true;
export const tool = "list";
export const description = "Your iPhone simulators, on every Mac";

export default function Index(_props: RouteSectionProps) {
  return <Simulators />;
}
