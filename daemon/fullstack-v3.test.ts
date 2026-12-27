// Tests for Pocket App Contract v3 (`"pocket": 3`) daemon support:
// manifest validator, Wayland-free daemonless OCI planner (`bwrap` / `proot` / `posix-rootfs`),
// and memory-aware `decideServicePlacement` across AYN Thor (12 GB) and RG DS Plus (953 MB).

import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildOciDriverCommandPlan,
  decideServicePlacement,
  detectBestOciDriver,
  detectHostArch,
  isOfficialAppId,
  resolveServicePlacementPlan,
  validatePocketAppManifest,
  type HostDeviceProfile,
  type PocketAppManifestV3,
} from "./fullstack-v3.ts";

function makePocketSurfManifest(): PocketAppManifestV3 {
  return {
    $schema: "https://pocketjs.dev/schema/pocket-3.json",
    pocket: 3,
    id: "dev.pocket-nexus.surf",
    title: "Pocket Surf",
    version: "0.3.0",
    applet: {
      version: 2,
      summary: "Wayland-free Ladybird PDL-2 browser for Omarchy Pocket",
      services: ["web", "glyphs"],
    },
    engine: {
      capabilities: {
        requires: [
          "surface.display_list.v2",
          "text.glyphs.baked",
          "input.buttons",
          "input.pointer",
          "net.http",
        ],
      },
    },
    app: {
      entry: "app/main.tsx",
      output: "pocket-surf-main",
      framework: "solid",
    },
    service: {
      version: 2,
      name: "web",
      runtime: "oci",
      image: {
        "linux-arm64": {
          sha256: `sha256:${"a".repeat(64)}`,
          entrypoint: ["/usr/bin/ladybird-hub", "--headless=pdl2"],
        },
        "darwin-arm64": {
          sha256: `sha256:${"b".repeat(64)}`,
          entrypoint: ["/usr/bin/ladybird-hub", "--headless=pdl2"],
        },
      },
      streams: [
        {
          name: "viewport",
          protocol: "pdl2",
          transport: "pbst1",
        },
      ],
      volumes: ["profile"],
      net: "unrestricted",
      resources: {
        minMemoryMb: 512,
        maxMemoryMb: 1536,
      },
      placement: "auto",
    },
  };
}

function makeWorkerReaderManifest(): PocketAppManifestV3 {
  return {
    pocket: 3,
    id: "com.community.reader",
    title: "Pocket Reader",
    version: "0.2.0",
    applet: {
      version: 2,
      summary: "Cloudflare workerd RSS reader with SQLite & KV bindings",
      services: ["reader", "glyphs"],
      hosts: ["hnrss.org", "feeds.arstechnica.com"],
    },
    app: {
      entry: "reader/main.tsx",
      output: "reader-main",
      framework: "solid",
    },
    service: {
      version: 2,
      name: "reader",
      runtime: "worker",
      entry: "reader/service.ts",
      compatibilityDate: "2026-12-01",
      sha256: `sha256:${"c".repeat(64)}`,
      bindings: {
        sqlite: ["feeds_db"],
        kv: ["reader_prefs"],
        blobs: ["snapshots"],
        outboundHosts: ["hnrss.org"],
      },
      resources: {
        minMemoryMb: 24,
        maxMemoryMb: 128,
      },
      placement: "auto",
    },
  };
}

function makeWasiDigestManifest(): PocketAppManifestV3 {
  return {
    pocket: 3,
    id: "com.community.digest",
    title: "Pocket Digest",
    version: "0.1.0",
    applet: {
      version: 2,
      summary: "Sandboxed WASI content digest micro-service",
      services: ["digest"],
    },
    app: {
      entry: "digest/main.tsx",
      output: "digest-main",
    },
    service: {
      version: 2,
      name: "digest",
      runtime: "wasi",
      entry: "digest/service.wasm",
      sha256: `sha256:${"d".repeat(64)}`,
      bindings: {
        kv: ["digest_stats"],
        outboundHosts: "none",
      },
      resources: {
        minMemoryMb: 8,
        maxMemoryMb: 32,
      },
      placement: "auto",
    },
  };
}

describe("Pocket App Contract v3 manifest validator", () => {
  test("accepts valid worker, wasi, and official oci (pdl2) manifests", () => {
    expect(isOfficialAppId("dev.pocket-nexus.surf")).toBe(true);
    expect(isOfficialAppId("org.omarchy.files")).toBe(true);
    expect(isOfficialAppId("com.community.reader")).toBe(false);

    expect(
      validatePocketAppManifest(makePocketSurfManifest(), {
        publisherIsOfficial: true,
        requirePackedHashes: true,
      }),
    ).toEqual({ ok: true, issues: [] });

    expect(
      validatePocketAppManifest(makeWorkerReaderManifest(), {
        publisherIsOfficial: false,
        requirePackedHashes: true,
      }),
    ).toEqual({ ok: true, issues: [] });

    expect(
      validatePocketAppManifest(makeWasiDigestManifest(), {
        publisherIsOfficial: false,
        requirePackedHashes: true,
      }),
    ).toEqual({ ok: true, issues: [] });
  });

  test("enforces pocket: 3, surface.display_list.v2 for pdl2 streams, and publisher / host ACLs", () => {
    const missingCap = makePocketSurfManifest();
    missingCap.engine = { capabilities: { requires: ["net.http"] } };
    const capRes = validatePocketAppManifest(missingCap, { publisherIsOfficial: true });
    expect(capRes.ok).toBe(false);
    expect(capRes.issues.some((i) => i.path === "engine.capabilities")).toBe(true);

    const wrongPocketVer = makeWorkerReaderManifest();
    wrongPocketVer.pocket = 2;
    const verRes = validatePocketAppManifest(wrongPocketVer);
    expect(verRes.ok).toBe(false);
    expect(verRes.issues.some((i) => i.path === "pocket")).toBe(true);

    // Third-party publisher cannot ship `oci` without explicit owner consent or claim `dev.pocket-nexus.*`
    const thirdPartyOci = makePocketSurfManifest();
    thirdPartyOci.id = "com.indie.browser";
    const ociDenied = validatePocketAppManifest(thirdPartyOci, { publisherIsOfficial: false });
    expect(ociDenied.ok).toBe(false);
    expect(ociDenied.issues.some((i) => i.path === "service.runtime")).toBe(true);

    const ociConsented = validatePocketAppManifest(thirdPartyOci, {
      publisherIsOfficial: false,
      allowThirdPartyOci: true,
    });
    expect(ociConsented.ok).toBe(true);

    const spoofedOfficial = makeWorkerReaderManifest();
    spoofedOfficial.id = "dev.pocket-nexus.spoof";
    const spoofRes = validatePocketAppManifest(spoofedOfficial, { publisherIsOfficial: false });
    expect(spoofRes.ok).toBe(false);
    expect(spoofRes.issues.some((i) => i.path === "id")).toBe(true);

    // Reserved host service name & undeclared outbound host are rejected
    const badBindings = makeWorkerReaderManifest();
    badBindings.service!.name = "glyphs";
    badBindings.service!.bindings!.outboundHosts = ["evil.attacker.example"];
    const bindRes = validatePocketAppManifest(badBindings);
    expect(bindRes.ok).toBe(false);
    expect(bindRes.issues.some((i) => i.path === "service.name")).toBe(true);
    expect(bindRes.issues.some((i) => i.path === "service.bindings.outboundHosts")).toBe(true);
  });
});

describe("Wayland-free daemonless OCI command planner", () => {
  test("selects bwrap on Linux/uConsole, proot on Android handhelds, and posix-rootfs on macOS", () => {
    expect(detectHostArch("linux", "arm64")).toBe("linux-arm64");
    expect(detectHostArch("darwin", "arm64")).toBe("darwin-arm64");

    // Bare-metal Arch Linux ARM (RG DS Plus / ClockworkPi uConsole)
    expect(detectBestOciDriver("linux", (bin) => bin === "bwrap", {})).toBe("bwrap");

    // Android handhelds (AYN Thor / Retroid Pocket Duo Lite)
    expect(
      detectBestOciDriver("linux", (bin) => bin === "bwrap" || bin === "proot", {
        OMARCHY_POCKET_PLATFORM: "android",
      }),
    ).toBe("proot");
    expect(
      detectBestOciDriver("linux", (bin) => bin === "proot", {}),
    ).toBe("proot");

    // macOS paired Pocket Hub
    expect(detectBestOciDriver("darwin", () => true, {})).toBe("posix-rootfs");
  });

  test("strips WAYLAND_DISPLAY and DISPLAY while forwarding HTTPS_PROXY only when net !== 'isolated'", () => {
    const tmp = mkdtempSync(join(tmpdir(), "omarchy-oci-plan-"));
    try {
      const rootfsDir = join(tmp, "rootfs");
      const dataDir = join(tmp, "data");
      const socketDir = join(tmp, "sock");
      mkdirSync(join(rootfsDir, "usr/bin"), { recursive: true });
      writeFileSync(join(rootfsDir, "usr/bin/ladybird-hub"), "#!/bin/sh\n");

      const hostEnv: NodeJS.ProcessEnv = {
        PATH: "/usr/bin:/bin",
        WAYLAND_DISPLAY: "wayland-0",
        DISPLAY: ":0",
        HTTPS_PROXY: "http://127.0.0.1:7890",
        HTTP_PROXY: "http://127.0.0.1:7890",
        NO_PROXY: "localhost,127.0.0.1",
      };

      // 1. Linux bare-metal / uConsole `bwrap` in isolated mode: `--unshare-net`, no proxy, no Wayland/X11
      const bwrapIsolated = buildOciDriverCommandPlan({
        driver: "bwrap",
        rootfsDir,
        dataDir,
        socketDir,
        serviceSocketPath: join(socketDir, "web.sock"),
        hostSocketPath: join(socketDir, "host.sock"),
        entrypoint: ["/usr/bin/ladybird-hub", "--headless=pdl2"],
        imageEnv: { WAYLAND_DISPLAY: "wayland-sneaky", DISPLAY: ":99", CUSTOM_FLAG: "1" },
        netMode: "isolated",
        hostEnv,
      });
      expect(bwrapIsolated.argv[0]).toBe("bwrap");
      expect(bwrapIsolated.argv).toContain("--unshare-net");
      expect(bwrapIsolated.env.WAYLAND_DISPLAY).toBeUndefined();
      expect(bwrapIsolated.env.DISPLAY).toBeUndefined();
      expect(bwrapIsolated.env.HTTPS_PROXY).toBeUndefined();
      expect(bwrapIsolated.env.HTTP_PROXY).toBeUndefined();
      expect(bwrapIsolated.env.CUSTOM_FLAG).toBe("1");

      // 2. Android (AYN Thor / Retroid Duo Lite) `proot` with outbound network: forwards HTTPS_PROXY, strips Wayland/X11
      const prootNetworked = buildOciDriverCommandPlan({
        driver: "proot",
        rootfsDir,
        dataDir,
        socketDir,
        serviceSocketPath: join(socketDir, "web.sock"),
        hostSocketPath: join(socketDir, "host.sock"),
        entrypoint: ["/usr/bin/ladybird-hub", "--headless=pdl2"],
        netMode: "unrestricted",
        hostEnv,
      });
      expect(prootNetworked.argv[0]).toBe("proot");
      expect(prootNetworked.argv).toContain(`${dataDir}:/data`);
      expect(prootNetworked.argv).toContain(`${socketDir}:/run/pocket`);
      expect(prootNetworked.env.POCKET_SERVICE_SOCKET).toBe("/run/pocket/service.sock");
      expect(prootNetworked.env.POCKET_HOST_SOCKET).toBe("/run/pocket/host.sock");
      expect(prootNetworked.env.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
      expect(prootNetworked.env.NO_PROXY).toBe("localhost,127.0.0.1");
      expect(prootNetworked.env.WAYLAND_DISPLAY).toBeUndefined();
      expect(prootNetworked.env.DISPLAY).toBeUndefined();

      // 3. macOS `pocket-hub` `posix-rootfs` resolves container binary inside rootfsDir & strips Wayland/X11
      const posixPlan = buildOciDriverCommandPlan({
        driver: "posix-rootfs",
        rootfsDir,
        dataDir,
        socketDir,
        serviceSocketPath: join(socketDir, "web.sock"),
        hostSocketPath: join(socketDir, "host.sock"),
        entrypoint: ["/usr/bin/ladybird-hub", "--headless=pdl2"],
        netMode: "allowlist",
        hostEnv,
      });
      expect(posixPlan.argv[0]).toBe(join(rootfsDir, "usr/bin/ladybird-hub"));
      expect(posixPlan.env.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
      expect(posixPlan.env.WAYLAND_DISPLAY).toBeUndefined();
      expect(posixPlan.env.DISPLAY).toBeUndefined();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Memory-aware decideServicePlacement", () => {
  const aynThor12Gb: HostDeviceProfile = {
    name: "AYN Thor (Snapdragon 8 Gen 2)",
    role: "handheld",
    arch: "linux-arm64",
    totalMemoryMb: 12288,
    availableMemoryMb: 8192,
  };

  const rgDsPlus953Mb: HostDeviceProfile = {
    name: "Anbernic RG DS Plus (RK3568)",
    role: "handheld",
    arch: "linux-arm64",
    totalMemoryMb: 953,
    availableMemoryMb: 380,
    hubLinkPreset: "fast-4g",
  };

  const macPocketHub: HostDeviceProfile = {
    name: "Mac Pocket Hub",
    role: "hub",
    arch: "darwin-arm64",
    totalMemoryMb: 32768,
    availableMemoryMb: 16384,
  };

  test("places 512 MB pocket-surf locally on 12 GB AYN Thor and offloads to paired pocket-hub over PBST-1 on 953 MB RG DS Plus", () => {
    const surfManifest = makePocketSurfManifest();

    // 12 GB AYN Thor has ample RAM -> runs locally over zero-loss Unix frame socket even when paired
    expect(decideServicePlacement(surfManifest, aynThor12Gb, true)).toBe("local");
    expect(resolveServicePlacementPlan(surfManifest, aynThor12Gb, true)).toEqual({
      placement: "local",
      streamTransport: "unix-frame",
      requiredMemoryMb: 512,
    });

    // 953 MB RG DS Plus (380 MB available < 512 MB minMemoryMb) -> automatically offloads to paired `pocket-hub` over `PBST-1`
    expect(decideServicePlacement(surfManifest, rgDsPlus953Mb, true)).toBe("hub");
    expect(resolveServicePlacementPlan(surfManifest, rgDsPlus953Mb, true)).toEqual({
      placement: "hub",
      streamTransport: "pbst1",
      requiredMemoryMb: 512,
    });

    // Lightweight 24 MB `workerd` & 8 MB `wasi` services still run locally on 953 MB RG DS Plus
    expect(decideServicePlacement(makeWorkerReaderManifest(), rgDsPlus953Mb, true)).toBe("local");
    expect(decideServicePlacement(makeWasiDigestManifest(), rgDsPlus953Mb, true)).toBe("local");

    // `pocket-hub` always executes locally, and explicit `placement: "hub"` throws if unpaired
    expect(decideServicePlacement(surfManifest, macPocketHub, false)).toBe("local");
    const hubOnly = makePocketSurfManifest();
    hubOnly.service!.placement = "hub";
    expect(() => decideServicePlacement(hubOnly, aynThor12Gb, false)).toThrow(/no Pocket Hub is paired/);
  });
});
