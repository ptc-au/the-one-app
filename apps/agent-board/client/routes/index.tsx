import type { RouteSectionProps } from "one";
import { BoardShell } from "../board.tsx";

export const entrypoint = true;
export const badge = "badge";
export const tool = "read";
export const description = "Agent Board's channels and thread list, optionally filtered by channel, task state, or board subject.";
export const args = {
  type: "object",
  properties: {
    channel: { type: "string", description: "Channel path or trailing-/ subtree" },
    state: { type: "string", description: "Filter tasks by state" },
    subject: { type: "string", description: "Board subject (users/..., groups/..., or network)" },
  },
} as const;

export default function BoardIndex(props: RouteSectionProps<typeof args>) {
  return <BoardShell route={{ channel: props.params.channel, state: props.params.state, subject: props.params.subject }} />;
}
