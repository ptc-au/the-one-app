import type { RouteSectionProps } from "one";
import { Shell } from "../../browse.tsx";

export const tool = "repo";
export const description = "One repo beside the list, as GitHub shows it: its files at a branch with the newest commit and README, its history, and its pull requests";
export const args = {
  type: "object",
  required: ["owner", "name"],
  properties: {
    owner: { type: "string", description: "Whose it is: alice for users/alice, a group's name, or the network's" },
    name: { type: "string", description: "Its name without its owner: notes" },
  },
} as const;

export default function Repo(props: RouteSectionProps<typeof args>) {
  return <Shell open={{ owner: props.params.owner, name: props.params.name }} />;
}
