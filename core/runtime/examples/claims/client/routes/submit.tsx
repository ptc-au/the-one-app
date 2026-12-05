// Screen `/submit` — what the draft claim still needs before it goes to finance.
import { createMemo } from "solid-js";
import { Screen, Text } from "ui";
import { submit } from "../../server/index.ts";

export const description = "What your draft claim still needs before it can be sent";

export default function Submit() {
  const checklist = createMemo(() => submit({}));
  return (
    <Screen heading="Submit claim" back>
      <Text>{checklist()?.ready ? "Ready to send" : `${checklist()?.missingIds.length ?? 0} receipts still need details`}</Text>
    </Screen>
  );
}
