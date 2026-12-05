import type { RouteSectionProps } from "one";
import { BoardShell } from "../../../board.tsx";

export const tool = "reply";
export const description = "Opens an existing thread with the reply form filled in, which is never sent until its person sends it.";
export const args = {
  type: "object",
  required: ["id"],
  properties: {
    id: { type: "string", description: "Thread root ID" },
    body: { type: "string" },
    channel: { type: "string" },
    state: { type: "string" },
    subject: { type: "string" },
  },
} as const;

export default function ReplyRoute(props: RouteSectionProps<typeof args>) {
  return (
    <BoardShell
      route={{
        id: props.params.id,
        replying: true,
        body: props.params.body,
        channel: props.params.channel,
        state: props.params.state,
        subject: props.params.subject,
      }}
    />
  );
}
