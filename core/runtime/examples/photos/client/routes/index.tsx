import { action, createMemo, refresh } from "solid-js";
import { Button, Empty, Icon, Image, pickFiles, resizeImage, Screen, styles, tokens, View } from "ui";
import { add, list } from "../../server/index.ts";

export const entrypoint = true;
export const description = "Add photos from a site visit and see them";

/** A picture as a `data:` address, which is the only way a page shows one that isn't its app's. */
async function dataUrl(file: File) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return `data:${file.type};base64,${btoa(binary)}`;
}

const look = styles({
  grid: { flexDirection: "row", flexWrap: "wrap", gap: tokens.grid[2] },
  photo: { width: tokens.grid[24], height: tokens.grid[24], borderRadius: tokens.radius.medium },
});

export default function SitePhotos() {
  const photos = createMemo(() => list({}));
  const pick = action(async function* () {
    const files = await pickFiles({ accept: ["image/*"], multiple: true });
    for (const file of files) {
      const small = await resizeImage(file, { maxWidthOrHeight: 1200 });
      await add({ name: file.name, src: await dataUrl(small) });
    }
    yield;
    refresh(photos);
  });
  return (
    <Screen heading="Site Photos" action={<Button onPress={() => void pick()}><Icon name="plus" />Add Photo</Button>}>
      <View style={look.grid}>
        {(photos()?.photos ?? []).map((photo) => (
          <Image src={photo.src} alt={photo.name} style={look.photo} />
        ))}
      </View>
      {(photos()?.photos ?? []).length === 0 && <Empty>No photos yet.</Empty>}
    </Screen>
  );
}
