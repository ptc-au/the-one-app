import type { RouteSectionProps } from "one";
import { StoreShell } from "../store.tsx";

export const entrypoint = true;
export const tool = "marketplace";
export const category = "app-store";
export const description = "App Store Marketplace: every app you can see in your network, by category";

export default function AppStoreIndex(_props: RouteSectionProps) {
  return <StoreShell />;
}
