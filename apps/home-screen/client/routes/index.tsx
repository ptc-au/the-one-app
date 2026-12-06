// The Home Screen: every owner's pages of apps and widgets, a row of screenfuls each, which the App Library follows
// (`library.tsx`). Both draw the same launcher (`../home.tsx`).
import type { RouteSectionProps } from "one";
import { Home } from "../home.tsx";

export const entrypoint = true;
export const category = "launcher";
export const tool = "pages";
export const description = "Your Home Screen: your pages of apps and widgets, everyone's and your groups'";

export default function HomeIndex(_props: RouteSectionProps) {
  return <Home shown="home" />;
}
