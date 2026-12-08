// Demo: says what the demo is, and leaves it. The Home Screen has it beside the example apps while the app is in demo mode.
import { defineApp } from "one";

export const app = defineApp({
  name: "demo",
  title: "Leave Demo",
  subtitle: "Go back to signing in",
  about: "Says what the demo is, and takes you out of it.",
  category: "Utilities",
  icon: "client/icon.svg",
});
