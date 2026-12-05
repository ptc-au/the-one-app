import type { RouteSectionProps } from "one";
import { SettingsShell } from "../../settings.tsx";

export const tool = "app";
export const description = "One app's page in Settings: owner, trust, notifications, services, and updates";
export const args = {
  type: "object",
  required: ["name"],
  properties: {
    name: { type: "string", description: "The name it goes by" },
    for: { type: "string", description: "Who it's deployed for: users/sam, groups/family or network" },
  },
} as const;

export default function SettingsApp(props: RouteSectionProps<typeof args>) {
  const { name, for: owner, ...rest } = props.params as { name: string; for?: string; [key: string]: unknown };
  return <SettingsShell opened={{ kind: "app", name, for: owner }} inputs={rest} />;
}
