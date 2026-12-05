// Omarchy Pocket's system.wifi contract and guest helpers (`globalThis.wifi`,
// capability "system.wifi"). Each device program answers it for its operating
// system (host/src/system.rs: NetworkManager through omarchy-pocketd on Linux,
// WifiManager on Android).

export const WIFI_SAVED_SLOTS = 3;

export const WIFI_STATE = {
  off: "off",
  /** Radio on, no access point. */
  idle: "idle",
  connecting: "connecting",
  connected: "connected",
} as const;
export type WifiState = (typeof WIFI_STATE)[keyof typeof WIFI_STATE];

export interface WifiSavedNetwork {
  /** The index connect(slot) and forget(slot) take: 0..saved.length - 1. */
  slot: number;
  /** "" when the slot holds no connection. */
  ssid: string;
}

export interface WifiAccessPoint {
  on: boolean;
  /** "" while off. */
  ssid: string;
  /** The access point's IPv4 address, where its page is served. */
  address: string;
  /** Stations associated now. */
  stations: number;
}

export interface WifiNetwork {
  ssid: string;
  /** 0..3 bars. */
  strength: number;
  /** A passphrase is required. */
  secure: boolean;
  /** Hosts that measure it: the signal, 0..100. */
  signal?: number;
  /** Hosts that report it: the system holds a saved connection for this
   *  network, so connect(slot) reaches it with no passphrase. */
  saved?: boolean;
}

export interface WifiStatus {
  state: WifiState;
  /** The access point in use; "" when not connected. */
  ssid: string;
  /** 0..3 bars. */
  strength: number;
  /** The device's IPv4 address; "" when it has none. */
  address: string;
  saved: WifiSavedNetwork[];
  /** Human-readable reason for the last refused or failed action. */
  error: string;
  /** Hosts with scan(): a scan is running. */
  scanning?: boolean;
  /** Hosts with scan(): the last scan's networks, strongest first, one entry
   *  per SSID. */
  networks?: WifiNetwork[];
  /** Hosts with startAccessPoint(): the access point the host serves. */
  accessPoint?: WifiAccessPoint;
}

export interface WifiOps {
  status(): string;
  setEnabled(on: boolean): boolean;
  connect(slot: number): boolean;
  scan?(): boolean;
  join?(ssid: string, passphrase: string): boolean;
  forget?(slot: number): boolean;
  disconnect?(): boolean;
  openSettings?(): boolean;
  startAccessPoint?(ssid: string): boolean;
  stopAccessPoint?(): boolean;
}

export function wifiHost(): WifiOps | null {
  const ns = (globalThis as { wifi?: unknown }).wifi;
  if (!ns || typeof ns !== "object") return null;
  const ops = ns as Partial<WifiOps>;
  return typeof ops.status === "function" &&
      typeof ops.setEnabled === "function" &&
      typeof ops.connect === "function"
    ? (ops as WifiOps)
    : null;
}

/** The radio's state, read on every call; null on hosts without the module. */
export function wifiStatus(): WifiStatus | null {
  const ops = wifiHost();
  if (!ops) return null;
  try {
    return JSON.parse(ops.status()) as WifiStatus;
  } catch {
    return null;
  }
}

export function setWifiEnabled(on: boolean): boolean {
  return wifiHost()?.setEnabled(on) ?? false;
}

const savedSlot = (slot: number) => Number.isInteger(slot) && slot >= 0 && slot < 0x10000;

/** Connect through a saved connection. */
export function connectSavedNetwork(slot: number): boolean {
  if (!savedSlot(slot)) return false;
  return wifiHost()?.connect(slot) ?? false;
}

/** The saved connection for `ssid` in a status, or -1. */
export function savedSlotOf(status: WifiStatus, ssid: string): number {
  return status.saved.find((saved) => saved.ssid === ssid)?.slot ?? -1;
}

export function wifiCanJoin(): boolean {
  const ops = wifiHost();
  return typeof ops?.scan === "function" && typeof ops.join === "function" &&
    typeof ops.forget === "function";
}

/** Start a scan; the result shows in `wifiStatus().networks`. */
export function scanNetworks(): boolean {
  return wifiHost()?.scan?.() ?? false;
}

/** Connect to a network and save it once connected. */
export function joinNetwork(ssid: string, passphrase: string): boolean {
  if (ssid.length === 0 || ssid.length > 32 || passphrase.length > 63) return false;
  return wifiHost()?.join?.(ssid, passphrase) ?? false;
}

export function forgetNetwork(slot: number): boolean {
  if (!savedSlot(slot)) return false;
  return wifiHost()?.forget?.(slot) ?? false;
}

export function wifiCanDisconnect(): boolean {
  return typeof wifiHost()?.disconnect === "function";
}

export function disconnectNetwork(): boolean {
  return wifiHost()?.disconnect?.() ?? false;
}

export function wifiHasSettings(): boolean {
  return typeof wifiHost()?.openSettings === "function";
}

export function openWifiSettings(): boolean {
  return wifiHost()?.openSettings?.() ?? false;
}

export function wifiCanServe(): boolean {
  const ops = wifiHost();
  return typeof ops?.startAccessPoint === "function" && typeof ops.stopAccessPoint === "function";
}

export function startAccessPoint(ssid: string): boolean {
  if (ssid.length === 0 || ssid.length > 32) return false;
  return wifiHost()?.startAccessPoint?.(ssid) ?? false;
}

export function stopAccessPoint(): boolean {
  return wifiHost()?.stopAccessPoint?.() ?? false;
}
