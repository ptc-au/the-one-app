import { createMemo } from "solid-js";
import type { RouteSectionProps } from "one";
import { Metadata, Screen } from "ui";
import { get } from "../../server/index.ts";

export const description = "One person's details";
export const args = {
  type: "object",
  properties: { id: { type: "string", description: "Which contact" } },
  required: ["id"],
} as const;

export default function Contact(props: RouteSectionProps<typeof args>) {
  const contact = createMemo(() => get({ id: props.params.id }));
  return (
    <Screen heading={contact()?.name ?? ""} back>
      <Metadata>
        <Metadata.Label title="Role" text={contact()?.role ?? ""} />
        <Metadata.Label title="Email" text={contact()?.email ?? ""} />
        <Metadata.Label title="Phone" text={contact()?.phone ?? ""} />
        <Metadata.Label title="Office" text={contact()?.city ?? ""} />
      </Metadata>
    </Screen>
  );
}
