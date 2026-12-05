// Bundle metadata reading (.pkb) for the Apps menu and companion service gating.
import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUNDLE_SECTION, encodeBundle, encodeIdentity } from "../vendor/pocketjs/contracts/spec/bundle.ts";
import { apps, bundleFacts, bundleFactsFromFile, manifest, readBundlePlan } from "./apps.ts";

function makeTestBundle(plan: Record<string, unknown>, profileHex = "a".repeat(64)): Uint8Array {
  const app = plan.app as { id: string; title: string; output: string };
  return encodeBundle({
    hostAbi: 1,
    profileHash: `sha256:${profileHex}`,
    sections: [
      { kind: BUNDLE_SECTION.identity, bytes: encodeIdentity({ output: app.output, id: app.id, title: app.title }) },
      { kind: BUNDLE_SECTION.plan, bytes: new TextEncoder().encode(JSON.stringify(plan)) },
      { kind: BUNDLE_SECTION.js, bytes: new TextEncoder().encode("0;\0") },
    ],
  });
}

test("readBundlePlan, bundleFacts, and manifest extract plan fields from a .pkb bundle", () => {
  const dir = mkdtempSync(join(tmpdir(), "omarchy-apps-"));
  try {
    const profileHex = "12".repeat(32);
    const bytes = makeTestBundle(
      {
        profileHash: `sha256:${profileHex}`,
        target: { id: "rg-ds-plus", hostAbi: 1 },
        app: {
          id: "dev.pocket-nexus.weather",
          title: "PocketJS: Weather",
          version: "0.3.0",
          output: "weather-main",
          entry: "weather/main.tsx",
          framework: "solid",
        },
        surfaces: { auxiliary: { logical: [512, 384], physical: [1024, 768], presentation: "native", rasterDensity: 2 } },
        features: { "input.buttons": true, "input.pointer": true },
        companions: ["store", "images"],
        domains: { worker: { entry: "lib/net-worker.ts", nodes: [{ name: "http", kind: "http" }], channels: [] } },
      },
      profileHex,
    );
    const file = join(dir, "weather.pkb");
    writeFileSync(file, bytes);

    const header = readBundlePlan(file);
    expect(header?.profile).toBe(profileHex);
    expect(header?.plan.app?.id).toBe("dev.pocket-nexus.weather");

    const facts = bundleFacts(bytes);
    expect(typeof facts).toBe("object");
    if (typeof facts !== "string") {
      expect(facts.id).toBe("dev.pocket-nexus.weather");
      expect(facts.title).toBe("PocketJS: Weather");
      expect(facts.version).toBe("0.3.0");
      expect(facts.services).toEqual(["store", "images"]);
      expect(facts.target).toBe("rg-ds-plus");
      expect(facts.profile).toBe(profileHex);
      expect(facts.applet).toBe(true);
    }
    expect(bundleFactsFromFile(file)).toEqual(facts);

    const m = manifest(file);
    expect(m.id).toBe("dev.pocket-nexus.weather");
    expect(m.companions).toEqual(["store", "images"]);
    expect(m.features?.["input.pointer"]).toBe(true);
    expect(m.hasWorker).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("apps() discovers .pkb bundles in the user's applets directory", () => {
  const home = mkdtempSync(join(tmpdir(), "omarchy-home-"));
  try {
    const dir = join(home, ".local", "share", "omarchy-pocket", "applets");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "demo.pkb"),
      makeTestBundle({
        profileHash: `sha256:${"b".repeat(64)}`,
        target: { id: "rg-ds-plus", hostAbi: 1 },
        app: { id: "oma.test.demo", title: "PocketJS: Demo", version: "1.0.0", output: "demo-main", entry: "demo/main.tsx", framework: "solid" },
        surfaces: { auxiliary: { logical: [512, 384], physical: [1024, 768], presentation: "native", rasterDensity: 2 } },
        features: { "input.buttons": true, "input.pointer": false },
        companions: ["store"],
      }),
    );
    const list = apps(home).filter((a) => a.applet?.startsWith(dir));
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: "demo.pkb",
      name: "Demo",
      aux: true,
      appletSurface: true,
      pad: true,
      hover: false,
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
