import type { RouteSectionProps } from "one";
import { BoardShell } from "../../../board.tsx";

export const tool = "thread";
export const description = "One thread in full, with its replies and its task, beside the channel list.";
export const args = {
  type: "object",
  required: ["id"],
  properties: {
    id: { type: "string", description: "Thread root ID" },
    channel: { type: "string", description: "The list beside it: its channel path or trailing-/ subtree" },
    state: { type: "string", description: "The list beside it: its tasks' state" },
    subject: { type: "string", description: "Board subject" },
  },
} as const;

export default function ThreadRoute(props: RouteSectionProps<typeof args>) {
  return <BoardShell route={{ id: props.params.id, channel: props.params.channel, state: props.params.state, subject: props.params.subject }} />;
}
