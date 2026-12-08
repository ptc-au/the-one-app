import { createMemo } from "solid-js";
import type { RouteSectionProps } from "one";
import { Metadata, Screen } from "ui";
import { get } from "../../server/index.ts";

export const description = "One site visit";
export const args = {
  type: "object",
  properties: { id: { type: "string", description: "Which visit" } },
  required: ["id"],
} as const;

export default function Visit(props: RouteSectionProps<typeof args>) {
  const visit = createMemo(() => get({ id: props.params.id }));
  return (
    <Screen heading={visit()?.site ?? ""} back>
      <Metadata>
        <Metadata.Label title="Status" text={visit()?.done ? "Done" : "To do"} />
        <Metadata.Label title="Notes" text={visit()?.notes || "None"} />
      </Metadata>
    </Screen>
  );
}
