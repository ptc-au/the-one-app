import type { RouteSectionProps } from "one";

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

export default function SettingsApp(_props: RouteSectionProps) {
  return undefined;
}
