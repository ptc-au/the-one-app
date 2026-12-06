import type { RouteSectionProps } from "one";
import { ListStyle, navigate } from "ui";
import Accounts from "../accounts.tsx";

export const entrypoint = true;
export const tool = "list";
export const description = "The Vault: your accounts, passwords and keys, what apps keep here, the requests waiting for you, and Security";
export const args = {
  type: "object",
  properties: {
    owner: { type: "string", description: "Whose Vault: users/<name>, groups/<name> or network; yours if left out" },
    item: { type: "string", description: "An item to open beside the list" },
    security: { type: "boolean", description: "Opens Security" },
    field: { type: "string", description: "A field of `item` to fill in, or empty for a new one" },
    add: { type: "string", description: "The section to add an item to" },
    create: { type: "string", description: "A type of item to name a new one of" },
    sheet: { type: "string", description: "What an app's own component for its item shows" },
    request: { type: "string", description: "A request waiting for you, by its id" },
    secret: { type: "boolean", description: "Whether a new field is secret" },
    hosts: { type: "string", description: "A new item's sites, separated by commas" },
    name: { type: "string", description: "A new item's name, as its app's tool takes it" },
  },
} as const;

export default function Vault(props: RouteSectionProps<typeof args>) {
  return (
    <ListStyle value="insetGrouped">
      <Accounts inputs={props.params} show={(inputs = {}, options) => navigate("/", inputs as Record<string, unknown>, options)} />
    </ListStyle>
  );
}
