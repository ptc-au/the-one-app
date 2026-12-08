import { createMemo } from "solid-js";
import { Icon, List, navigate, Row, Screen } from "ui";
import { list } from "../../server/index.ts";

export const entrypoint = true;
export const description = "Browse the team";

export default function Contacts() {
  const data = createMemo(() => list({}));
  return (
    <Screen heading="Directory">
      <List each={data()?.contacts ?? []} keyed={(contact) => contact.id}>
        {(contact) => <Row start={<Icon name="user" />} heading={contact().name} text={contact().role} onPress={() => navigate(`/${contact().id}`)} />}
      </List>
    </Screen>
  );
}
