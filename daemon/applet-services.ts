// The applets' own services (vendor/applets/services: discord, podcasts,
// youtube), which Pocket Hub runs as packages on a computer. This daemon calls
// the same modules in its own process: each answers web requests, and a media
// stream it opens listens on this device, where the player is.
//
// Discord's bot token is the file `services/discord/token` of the companion's
// store. YouTube runs yt-dlp and ffmpeg, Podcasts ffmpeg, from Arch's packages;
// a yt-dlp in the store's `tools` comes before Arch's, which YouTube's video
// servers refuse once it is out of date.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createDiscord } from "../vendor/applets/services/discord/discord.ts";
import { createPodcasts } from "../vendor/applets/services/podcasts/podcasts.ts";
import { createYoutube } from "../vendor/applets/services/youtube/youtube.ts";
import type { ServiceContext, ServiceProvider } from "../vendor/pocket-hub/tools/companion/services.ts";

const MEDIA_HOST = "127.0.0.1";

interface AppletService {
  fetch(request: Request): Response | Promise<Response>;
  stop(): void;
}

/** An applet's service as a provider of this daemon's service host. */
export function provider(name: string, service: AppletService): ServiceProvider {
  return {
    name,
    async handle(request) {
      const url = new URL(`http://${name}.service${request.path}`);
      url.search = request.query.toString();
      const bodyless = request.method === "GET" || request.method === "HEAD";
      const answer = await service.fetch(new Request(url, { method: request.method, signal: request.signal, ...(bodyless ? {} : { body: request.body as BodyInit }) }));
      return { status: answer.status, headers: Object.fromEntries(answer.headers), body: new Uint8Array(await answer.arrayBuffer()) };
    },
    close: () => service.stop(),
  };
}

export const APPLET_SERVICES: Record<string, (context: ServiceContext) => ServiceProvider> = {
  discord({ storeDir, log }) {
    const data = join(storeDir, "services", "discord");
    mkdirSync(data, { recursive: true, mode: 0o700 });
    return provider("discord", createDiscord({ data, log }));
  },
  podcasts: ({ log }) => provider("podcasts", createPodcasts({ log, mediaHost: MEDIA_HOST })),
  youtube({ storeDir, log }) {
    const tools = join(storeDir, "tools");
    const path = (process.env.PATH ?? "").split(":").filter((dir) => dir !== tools);
    process.env.PATH = [tools, ...path].join(":");
    return provider("youtube", createYoutube({ log, mediaHost: MEDIA_HOST }));
  },
};
