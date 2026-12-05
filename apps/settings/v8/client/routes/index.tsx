import type { RouteSectionProps } from "one";
import { SettingsShell } from "../settings.tsx";

export const description = "Settings' sidebar: every app's settings sections and every installed app";

export default function SettingsIndex(_props: RouteSectionProps) {
  return <SettingsShell />;
}
