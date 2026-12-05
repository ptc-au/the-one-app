// The App Library: every app that runs for you, by category, the Home Screen's last screen (`../home.tsx`).
import type { RouteSectionProps } from "one";
import { Home } from "../home.tsx";

export const description = "Your App Library: every app that runs for you, yours, your groups' and everyone's, by category";

export default function AppLibrary(_props: RouteSectionProps) {
  return <Home shown="library" />;
}
