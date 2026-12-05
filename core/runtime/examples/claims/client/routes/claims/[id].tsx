// Screen route `/claims/[id]` — Single submitted claim with optimistic mark-paid action.
import { createOptimisticStore } from "solid-js";
import { action, type RouteProps } from "one";
import { Button, Screen, Text } from "ui";
import { claim, mark_paid } from "../../../server/index.ts";

export const description = "View a submitted expense claim and mark it paid";
export const args = {
  type: "object",
  properties: { id: { type: "string", description: "Claim id" } },
  required: ["id"],
} as const;

export default function ClaimScreen(props: RouteProps<typeof args>) {
  const [state, setState] = createOptimisticStore(
    () => claim({ id: props.params.id }),
    { id: props.params.id, status: "sent", total_cents: 0, paid_at: null as number | null },
  );

  const pay = action(async () => {
    setState((draft) => { draft.status = "paid"; });
    await mark_paid({ id: props.params.id });
  });

  return (
    <Screen heading={`Claim ${state.id}`} back>
      <Text>{`Status: ${state.status}`}</Text>
      <Button loading={pay.pending()} onPress={() => pay()}>Mark Paid</Button>
    </Screen>
  );
}
