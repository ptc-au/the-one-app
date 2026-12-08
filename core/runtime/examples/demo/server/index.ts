// Demo: the Home Screen of a network that has only a few example apps, for someone trying the app with no network.
import { defineApp } from "one";

export const app = defineApp({
  name: "demo",
  title: "Demo",
  subtitle: "Try the app with example apps",
  about: "A few small example apps that keep what you add only until you leave the demo.",
  category: "Utilities",
  icon: "client/icon.svg",
});
