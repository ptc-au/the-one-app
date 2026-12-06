import type { RouteSectionProps } from "one";
import ComputerUse from "../screens.tsx";

export const entrypoint = true;
export const tool = "screens";
export const description = "The screens your agents can use, with who last used each and for what";

export default function Screens(_props: RouteSectionProps) {
  return <ComputerUse />;
}
