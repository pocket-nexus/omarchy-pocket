import { parsePocketProfile } from "../vendor/pocketjs/framework/src/profile.ts";
import { defineHostConfig } from "../vendor/pocketjs/framework/src/host-config.ts";
import { HOST_CAPABILITIES } from "../host/pocket.host.config.ts";
import contract from "./pocket.host.json" with { type: "json" };

/** The f9900 phone: the host program (host/, feature `wayland`) as one
 *  full-screen window of the phone's own Wayland desktop, on its 720x540
 *  touch panel, with the phone's keyboard as text events and the Phone key as
 *  START (host/src/f9900.rs, host/src/window.rs). The auxiliary surface hosts
 *  the applets' touch surfaces; no panel shows it. */
const selected = parsePocketProfile(contract);
const absent = selected.capabilities.filter((capability) => !HOST_CAPABILITIES.includes(capability));
if (absent.length) throw new Error(`${selected.id}: host contract promises capabilities absent from the host program: ${absent.join(", ")}`);

// tools/f9900.ts builds the program and the shell; `pocket compile` reads the host contract from here.
export default defineHostConfig({
  host: "./pocket.host.json",
});
