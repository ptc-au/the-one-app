import type { RouteSectionProps } from "one";
import { Shell } from "../browse.tsx";

export const entrypoint = true;
export const tool = "list";
export const description = "The repos you may read, the latest pushed first, with a way to make one and to accept one moved to you";

export default function Repos(_props: RouteSectionProps) {
  return <Shell />;
}
