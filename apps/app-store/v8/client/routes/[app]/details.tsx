import type { RouteSectionProps } from "one";
import { StoreShell } from "../../store.tsx";

export const tool = "details";
export const description = "Everything else an app is made of: its tools and whether it's trusted";
export const args = {
  type: "object",
  required: ["app"],
  properties: { app: { type: "string", description: "Its artifact, as `marketplace` lists it: network/apps/notes" } },
} as const;

export default function AppStoreDetails(props: RouteSectionProps<typeof args>) {
  return <StoreShell app={props.params.app} details />;
}
