import { defineHostConfig } from "./vendor/pocketjs/framework/src/host-config.ts";
// Validate each host contract's capabilities against host/pocket.host.config.ts.
import "./host/pocket.host.config.ts";
import "./uconsole/pocket.host.config.ts";
import "./f9900/pocket.host.config.ts";
import "./android/handhelds/ayn-thor/pocket.host.config.ts";
import "./android/handhelds/retroid-pocket-duo-lite/pocket.host.config.ts";

// Unified host config for Omarchy Pocket's shell across all four device profiles.
// Compile with: pocket compile --config pocket.host.config.ts --target <id> --output <file.pkb>
export default defineHostConfig({
  hosts: [
    "./host/pocket.host.json",
    "./uconsole/pocket.host.json",
    "./f9900/pocket.host.json",
    "./android/handhelds/ayn-thor/pocket.host.json",
    "./android/handhelds/retroid-pocket-duo-lite/pocket.host.json",
  ],
  app: {
    id: "dev.pocket-nexus.omarchy-pocket",
    title: "Omarchy Pocket",
    version: "0.1.0",
    entry: "shell/src/main.tsx",
    output: "omarchy-pocket-main",
    framework: "solid",
    viewport: {
      fixed: {
        logical: [
          [512, 384],
          [640, 360],
          [360, 270],
        ],
        presentation: "native",
      },
    },
    surfaces: {
      auxiliary: {
        adaptive: {
          min: [413, 320],
          max: [640, 384],
        },
      },
    },
    features: [
      "text.glyphs.baked",
      "input.buttons",
      "display.auxiliary",
      "input.touch.auxiliary",
      "input.text",
      "system.wifi",
    ],
  },
});
