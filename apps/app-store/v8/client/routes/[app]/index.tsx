import type { RouteSectionProps } from "one";
import { StoreShell } from "../../store.tsx";

export const description = "An app's page in the Marketplace, by its artifact: what it is, who it runs for and what it requires";
export const args = {
  type: "object",
  required: ["app"],
  properties: { app: { type: "string", description: "Its artifact, as `marketplace` lists it: network/apps/notes" } },
} as const;

export default function AppStoreApp(props: RouteSectionProps<typeof args>) {
  return <StoreShell app={props.params.app} />;
}
