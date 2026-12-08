import { Button, client, Screen, Text } from "ui";

export const entrypoint = true;
export const description = "About this demo, and leaving it";

export default function Demo() {
  return (
    <Screen heading="Demo">
      <Text>You're trying the app with example apps. Nothing here leaves this device, and what you add is gone when you leave the demo or quit the app.</Text>
      <Button onPress={() => void client({ leave: true })}>Leave Demo</Button>
    </Screen>
  );
}
