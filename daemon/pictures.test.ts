// The pictures of Pocket Hub's providers, with the texture codes this runtime reads.
import { expect, test } from "bun:test";
import type { ServiceProvider } from "../vendor/pocket-hub/tools/companion/services.ts";
import { encodeImageEntry as earlierEntry } from "../vendor/pocket-hub/vendor/pocketjs/framework/compiler/pak.ts";
import { PSM } from "../vendor/pocket-hub/vendor/pocketjs/contracts/spec/spec.ts";
import { encodeImageEntry } from "../vendor/pocketjs/framework/compiler/pak.ts";
import { TEX_FORMAT } from "../vendor/pocketjs/contracts/spec/spec.ts";
import { currentPicture, currentPictures } from "./pictures.ts";

// pixels with nothing in common, which PocketJS keeps as they are: it packs a picture that gets smaller
const picture = { width: 8, height: 8, rgba: new Uint8Array(8 * 8 * 4).map((_, i) => (i % 4 === 3 ? 255 : (i * i * 151 + i * 97) >> 3)) };

test("a provider's picture is the entry this PocketJS would have written", () => {
  expect(currentPicture(earlierEntry(picture, PSM.PSM_8888, 1))).toEqual(encodeImageEntry(picture, TEX_FORMAT.RGBA8, 1));
  expect(currentPicture(earlierEntry(picture, PSM.PSM_5650, 1))).toEqual(encodeImageEntry(picture, TEX_FORMAT.BGR565, 1));
});

test("only a picture's body changes, and the provider stays the one that answers", async () => {
  const entry = earlierEntry(picture, PSM.PSM_8888, 0);
  const provider = {
    name: "x",
    answers: 0,
    async handle(request: { path: string }) {
      this.answers++;
      const type = request.path === "/avatar" ? "application/x-pocket-img" : "application/octet-stream";
      return { status: 200, headers: { "Content-Type": type }, body: entry };
    },
    close() {
      this.answers = -1;
    },
  };
  const wrapped = currentPictures(provider as unknown as ServiceProvider);
  const ask = (path: string) => wrapped.handle({ path } as Parameters<ServiceProvider["handle"]>[0]);
  expect((await ask("/avatar")).body[4]).toBe(TEX_FORMAT.RGBA8);
  expect((await ask("/file")).body).toEqual(entry);
  expect(provider.answers).toBe(2);
  wrapped.close?.();
  expect(provider.answers).toBe(-1);
});
