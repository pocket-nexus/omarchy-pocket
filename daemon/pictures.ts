// The pictures the companion services send an app are IMG entries (PocketJS
// contracts/spec/spec.ts): width, height, a texture format code, flags, then
// pixels. The providers of vendor/pocket-hub are written against a PocketJS
// whose codes had the PSP's order; the runtime reads TEX_FORMAT's.
import { join } from "node:path";
import type { ServiceProvider } from "../vendor/pocket-hub/tools/companion/services.ts";
import { TEX_FORMAT } from "../vendor/pocketjs/contracts/spec/spec.ts";

const FORMAT_AT = 4;
/** TEX_FORMAT's code for each of the earlier ones: PSM_5650, PSM_4444, PSM_8888, PSM_T8 */
const CODES: Readonly<Record<number, number>> = { 0: TEX_FORMAT.BGR565, 2: TEX_FORMAT.ABGR4444, 3: TEX_FORMAT.RGBA8, 5: TEX_FORMAT.INDEXED8 };

/** An IMG entry a provider of vendor/pocket-hub made, with the runtime's code. */
export function currentPicture(entry: Uint8Array): Uint8Array {
  const code = CODES[entry[FORMAT_AT] ?? -1];
  if (code === undefined) return entry;
  const out = entry.slice();
  out[FORMAT_AT] = code;
  return out;
}

/** The provider with every picture it answers put through `currentPicture`. */
export function currentPictures(provider: ServiceProvider): ServiceProvider {
  return new Proxy(provider, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      if (key !== "handle") return value.bind(target);
      return async (...args: Parameters<ServiceProvider["handle"]>) => {
        const response = await target.handle(...args);
        const type = Object.entries(response.headers).find(([name]) => name.toLowerCase() === "content-type")?.[1];
        return type === "application/x-pocket-img" ? { ...response, body: currentPicture(response.body) } : response;
      };
    },
  });
}

/** Where a service of this daemon keeps pictures it made. The directory names
 *  the codes they were written with: entries of another PocketJS are not read. */
export function pictureCache(home: string, service: string): string {
  return join(home, ".cache", "omarchy-pocket", `${service}-tex1`);
}
