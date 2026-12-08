import type { RouteSectionProps } from "one";

export const tool = "section";
export const description = "One section of Settings' sidebar, by the app that adds it and its component";
export const args = {
  type: "object",
  required: ["app"],
  properties: {
    app: { type: "string", description: "The app that adds it, like vault" },
    section: { type: "string", description: "Its component, like accounts" },
  },
} as const;

export default function SettingsSection(_props: RouteSectionProps) {
  return undefined;
}
