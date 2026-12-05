// Screen route `/details` — Person's claim details (name, RC, approver).
import { createOptimisticStore } from "solid-js";
import { action, type RouteProps } from "one";
import { Input, Screen } from "ui";
import { details, update_details } from "../../server/index.ts";

export const description = "Edit your personal claim details, RC, and approver";

export default function DetailsScreen(_props: RouteProps) {
  const [state, setState] = createOptimisticStore(
    () => details({}),
    { name: null as string | null, email: null as string | null, rc: null as string | null, approver_email: null as string | null, drive_folder_id: null as string | null },
  );

  const saveRc = action(async (rc: string) => {
    setState((draft) => { draft.rc = rc; });
    await update_details({ rc });
  });

  return (
    <Screen heading="Your Details" back>
      <Input value={state.rc ?? ""} placeholder="RC code" onChangeText={(rc) => void saveRc(rc)} />
    </Screen>
  );
}
