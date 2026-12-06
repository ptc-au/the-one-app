import type { RouteSectionProps } from "one";
import { SettingsShell } from "../settings.tsx";

export const entrypoint = true;
export const tool = "sections";
export const category = "settings";
export const badge = "badge";
export const description = "Settings' sidebar: every app's settings sections and every installed app";

export default function SettingsIndex(_props: RouteSectionProps) {
  return <SettingsShell />;
}
