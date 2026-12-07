import { defineVars, illustration } from "ui"

/** The gallery's own tokens: a brand colour, light and dark, and a length. */
export const brand = defineVars({
  accent: illustration("a brand's own colour, as an app of its own would have", { default: "#d6336c", dark: "#ff6b9d" }),
  tile: 56,
})
