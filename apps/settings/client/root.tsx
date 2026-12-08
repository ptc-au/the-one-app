import type { RouteSectionProps } from "one";
import { SettingsShell } from "./settings.tsx";

type Opened = { app?: string; section?: string; name?: string; for?: string; [key: string]: unknown };

// The shell stays drawn as one section or app is picked after another: its routes only say what's open.
export default function Root(props: RouteSectionProps) {
  const params = () => props.params as Opened;
  return (
    <SettingsShell
      opened={params().name ? { kind: "app", name: params().name!, for: params().for } : params().app ? { kind: "section", app: params().app!, section: params().section } : undefined}
      inputs={(({ app, section, name, for: owner, ...rest }) => rest)(params())}
    />
  );
}
