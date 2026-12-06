import type { RouteSectionProps } from "one";
import { Emulators } from "../emulators.tsx";

export const entrypoint = true;
export const tool = "list";
export const description = "Your Android emulators, on every machine";

export default function Index(_props: RouteSectionProps) {
  return <Emulators />;
}
