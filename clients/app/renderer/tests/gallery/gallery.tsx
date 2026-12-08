// Every component of the UI library in each of its states, as scenes (`<family>.scenes.tsx`): one page that
// draws them all, under their families, or the one its link names (`#Buttons/Variants`), alone, as the scenes'
// runner (clients/app/renderer/tests/screenshot.js) draws each, natively and on the web; `#scenes` lists them for it. What follows a `?` in a
// link is the scene's own to read, as a URL's query is (`#Generated/Random?seed=7`).
// Nothing here calls a tool.
import { For, Show } from "solid-js"
import { link, render, type Scene, type Scenes, ScrollView, Section, styles, Text, tokens, View } from "ui"
import buttons from "./buttons.scenes.tsx"
import calendar from "./calendar.scenes.tsx"
import careless from "./careless.scenes.tsx"
import charts from "./charts.scenes.tsx"
import effects from "./effects.scenes.tsx"
import fields from "./fields.scenes.tsx"
import generated from "./generated.scenes.tsx"
import images from "./images.scenes.tsx"
import lists from "./lists.scenes.tsx"
import long from "./long.scenes.tsx"
import live from "./live.scenes.tsx"
import motion from "./motion.scenes.tsx"
import routes from "./routes.scenes.tsx"
import over from "./over.scenes.tsx"
import screens from "./screens.scenes.tsx"
import states from "./states.scenes.tsx"
import styling from "./styling.scenes.tsx"
import taps from "./taps.scenes.tsx"
import tabs from "./tabs.scenes.tsx"
import text from "./text.scenes.tsx"
import transitions from "./transitions.scenes.tsx"
import widgets from "./widgets.scenes.tsx"

const look = styles({
  page: { padding: tokens.grid[4], gap: tokens.grid[6] },
  title: { font: tokens.type.title },
  scene: { gap: tokens.grid[2] },
  name: { font: tokens.type.caption, color: tokens.colour.secondaryLabel },
  alone: { padding: tokens.grid[4], gap: tokens.grid[4] },
  // A scene alone keeps clear of what a phone keeps for itself, its status bar and home indicator, as a page does.
  safe: { paddingTop: tokens.length.safeTop, paddingBottom: tokens.length.safeBottom, paddingStart: tokens.length.safeLeft, paddingEnd: tokens.length.safeRight },
})

const scenes: Scenes = { ...text, ...images, ...buttons, ...lists, ...calendar, ...charts, ...fields, ...states, ...tabs, ...taps, ...widgets, ...over, ...live, ...long, ...motion, ...transitions, ...effects, ...careless, ...styling, ...screens, ...routes, ...generated }
const draw = (scene: Scene) => (typeof scene === "function" ? scene() : scene.render())
const named = () => {
  const to = link()
  return to && decodeURIComponent(to).split("?")[0]
}
const families = [...new Set(Object.keys(scenes).map((name) => name.split("/")[0]))]

/** Every scene by name, with what's pressed first and the gestures played on it, which the scenes' runners read
 * (`#scenes`). */
const listed = () =>
  JSON.stringify(Object.entries(scenes).map(([name, scene]) => (typeof scene === "function" ? { name, taps: [] } : { name, taps: scene.taps ?? [], size: scene.size, touch: scene.touch, os: scene.os, errors: scene.errors, safeArea: scene.safeArea, titleRow: scene.titleRow, launching: scene.launching, motions: scene.motions, checks: scene.checks, repeats: scene.repeats, seeds: scene.seeds })))

render(() => (
  <Show when={named() !== "scenes"} fallback={<Text>{listed()}</Text>}>
  <Show
    when={named() ? scenes[named()!] : undefined}
    fallback={
      <ScrollView style={look.page}>
        <Text role="heading" aria-level={1} style={look.title}>
          Gallery
        </Text>
        <For each={families}>
          {(family) => (
            <Section heading={family}>
              <For each={Object.keys(scenes).filter((name) => name.startsWith(`${family}/`) && typeof scenes[name] === "function")}>
                {(name) => (
                  <View style={look.scene}>
                    <Text style={look.name}>{name.slice(family.length + 1)}</Text>
                    {draw(scenes[name])}
                  </View>
                )}
              </For>
            </Section>
          )}
        </For>
      </ScrollView>
    }
  >
    {(scene) => {
      const shown = scene()
      return typeof shown !== "function" && shown.layout === "fullscreen" ? draw(shown) : <View style={look.safe}><View style={look.alone}>{draw(shown)}</View></View>
    }}
  </Show>
  </Show>
))
