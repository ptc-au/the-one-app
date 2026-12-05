// Screen route `/receipts/[id]` — Receipt detail with optimistic edit via Solid `action()`.
import { createOptimisticStore } from "solid-js";
import { action, type RouteProps } from "one";
import { Button, Input, Screen } from "ui";
import { receipt, remove_receipt, update_receipt } from "../../../server/index.ts";

export const description = "Inspect and edit a single receipt in your draft claim";
export const args = {
  type: "object",
  properties: { id: { type: "string", description: "Receipt id" } },
  required: ["id"],
} as const;

export default function ReceiptScreen(props: RouteProps<typeof args>) {
  const [state, setState] = createOptimisticStore(
    () => receipt({ id: props.params.id }),
    { id: props.params.id, vendor: null as string | null, amount_cents: null as number | null, category: null as string | null, status: "reading" },
  );

  const saveVendor = action(async (vendor: string) => {
    setState((draft) => { draft.vendor = vendor; });
    await update_receipt({ id: props.params.id, vendor });
  });

  const remove = action(async () => {
    await remove_receipt({ id: props.params.id });
    props.navigate("/", { replace: true });
  });

  return (
    <Screen heading={state.vendor ?? "Receipt"} back>
      <Input value={state.vendor ?? ""} placeholder="Vendor" onChangeText={(v) => void saveVendor(v)} />
      <Button variant="outline" loading={remove.pending()} onPress={() => remove()}>Remove</Button>
    </Screen>
  );
}
