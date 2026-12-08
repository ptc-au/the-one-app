import { Button, client, Icon, List, open, Row, Screen, Text } from "ui";

export const entrypoint = true;
export const category = "launcher";
export const description = "Try the example apps";

const apps = [
  { name: "tasks", title: "Tasks", text: "A list, and a form that adds to it", icon: "list-checks" },
  { name: "contacts", title: "Contacts", text: "A list, and a page for each person", icon: "user" },
  { name: "photos", title: "Photos", text: "Pick a photo and see it here", icon: "image" },
] as const;

export default function Demo() {
  return (
    <Screen heading="Demo">
      <List each={apps} keyed={(app) => app.name}>
        {(app) => <Row heading={app().title} text={app().text} start={<Icon name={app().icon} />} onPress={() => void open(app().name)} />}
      </List>
      <Text>Nothing here leaves this device, and what you add is gone when you leave the demo.</Text>
      <Button onPress={() => void client({ leave: true })}>Leave Demo</Button>
    </Screen>
  );
}
