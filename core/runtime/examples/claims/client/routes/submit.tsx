// Screen route `/submit` — Final checklist before sending the claim.
import { createMemo } from "solid-js";
import type { RouteProps } from "one";
import { Screen, Text } from "ui";
import { submit } from "../../server/index.ts";

export const description = "Review remaining questions and submit your draft claim";

export default function SubmitScreen(_props: RouteProps) {
  const state = createMemo(() => submit({}));
  return (
    <Screen heading="Submit Claim" back>
      <Text>{state()?.ready ? "Ready to send" : `${state()?.missingIds.length ?? 0} receipts still need details`}</Text>
    </Screen>
  );
}
