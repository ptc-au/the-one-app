// A code a camera reads, which signs a device in where it's scanned: written once on the drawing primitives
// (#primitives), the same on the sign-in page, in Add a Device and wherever a device's key is asked for.
import { Show } from "solid-js"
import type { JSX } from "@solidjs/web"
import { renderSVG } from "uqr"
import { Image, Text, View } from "#primitives"
import { Button, Icon, Spinner } from "./button.tsx"
import { styles } from "../styles.ts"
import { tokens } from "../tokens.ts"

const look = styles({
  // White in light and dark, as a code a camera reads needs dark on light, off what it's on by its edge.
  tile: {
    position: "relative",
    width: tokens.length.qrCode,
    height: tokens.length.qrCode,
    padding: tokens.grid[2],
    borderRadius: tokens.radius.large,
    borderWidth: tokens.length.hairline,
    borderColor: tokens.colour.quinaryLabel,
    backgroundColor: tokens.colour.thumb,
    alignItems: "center",
    justifyContent: "center",
  },
  // A code that's hidden, or used, shows none: a plain tile, which nothing reads.
  plain: { backgroundColor: tokens.colour.quinaryLabel },
  code: { width: "100%", height: "100%" },
  // What's over the tile once it's scanned, or before it's shown.
  over: { position: "absolute", top: 0, start: 0, width: "100%", height: "100%", alignItems: "center", justifyContent: "center", gap: tokens.grid[2] },
  done: { width: tokens.grid[10], height: tokens.grid[10], alignItems: "center", justifyContent: "center", borderRadius: tokens.radius.full, backgroundColor: tokens.colour.onThumb, color: tokens.colour.thumb },
  said: { font: tokens.type.headline, color: tokens.colour.onThumb },
  faded: { opacity: 0.12 },
  // The code with the words under it, in the middle of where it is.
  column: { alignItems: "center", gap: tokens.grid[3], textAlign: "center" },
})

/// `<QrCode link={link} label="A code that signs in your phone" />`: a code a phone's camera reads, as a link to
/// open. With `covered` it's hidden behind Show Code, which `onShow` makes it shown, for a code that signs whoever
/// scans it in; with no `link` yet it's being made. Once a device has read it, `scanned` says so over it ("Scanned"),
/// the code faded, as it works once. Its children are the words under it, in the middle beneath it: `<QrCode …>Scan
/// with your phone's camera</QrCode>`.
export function QrCode(props: { link?: string; label: string; covered?: boolean; onShow?: () => void; scanned?: JSX.Element; children?: JSX.Element }) {
  const drawn = () => props.link && `data:image/svg+xml,${encodeURIComponent(renderSVG(props.link, { border: 0 }))}`
  const tile = (
    <View role="group" aria-label={props.label} style={[look.tile, (props.covered || !props.link) && look.plain]}>
      <Show
        when={!props.covered}
        fallback={
          <View style={look.over}>
            <Button variant="outline" onPress={() => props.onShow?.()}>
              <Icon name="eye" along />
              Show Code
            </Button>
          </View>
        }
      >
        <Show when={drawn()} fallback={<Spinner delay />}>
          {(code) => <Image src={code()} alt={props.label} style={[look.code, !!props.scanned && look.faded]} />}
        </Show>
        <Show when={props.scanned}>
          <View style={look.over}>
            <View style={look.done}>
              <Icon name="check" />
            </View>
            <Text style={look.said}>{props.scanned}</Text>
          </View>
        </Show>
      </Show>
    </View>
  )
  return (
    <Show when={props.children} fallback={tile}>
      <View style={look.column}>
        {tile}
        <Text>{props.children}</Text>
      </View>
    </Show>
  )
}
