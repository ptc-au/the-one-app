import { createSignal } from "solid-js";
import type { RouteSectionProps } from "one";
import { ListStyle } from "ui";
import BackupsSection from "../backups.tsx";

export const tool = "restore";
export const description = "Opens Backups with its Restore form filled in, which is never sent until its person sends it.";
export const args = {
  type: "object",
  properties: {
    backup: { type: "string", description: "Which backup, as `status` lists them. The newest if left out" },
    blobs: { type: "string", description: "What to bring back, by how its blobs' names start: users/alice/ for a person, users/alice/own/notes/ for what one app keeps for them, or one blob's whole name" },
  },
} as const;

export default function RestoreRoute(props: RouteSectionProps<typeof args>) {
  const [inputs, show] = createSignal<{ restore?: string; blobs?: string }>({ restore: props.params.backup ?? "", blobs: props.params.blobs });
  return (
    <ListStyle value="insetGrouped">
      <BackupsSection inputs={inputs()} show={(next) => show(next ?? {})} />
    </ListStyle>
  );
}
