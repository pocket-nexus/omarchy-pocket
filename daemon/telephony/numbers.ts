// Telephone numbers as the f9900's Phone and Messages compare and show them.
// The same person is +8613800000000 in one message and 13800000000 in the
// next: `numberKey` brings both to one form, the one GNOME's apps store
// (E.164 where a number has it, the digits themselves for a short code), so
// what they left in their databases is found again. No imports: the shell
// uses this file too.

/** Calling code and the trunk prefix dialled inside the country. */
const COUNTRIES: Record<string, { code: string; trunk: string }> = {
  CN: { code: "86", trunk: "0" }, HK: { code: "852", trunk: "" }, MO: { code: "853", trunk: "" }, TW: { code: "886", trunk: "0" },
  US: { code: "1", trunk: "1" }, CA: { code: "1", trunk: "1" }, GB: { code: "44", trunk: "0" }, IE: { code: "353", trunk: "0" },
  DE: { code: "49", trunk: "0" }, FR: { code: "33", trunk: "0" }, NL: { code: "31", trunk: "0" }, BE: { code: "32", trunk: "0" },
  CH: { code: "41", trunk: "0" }, AT: { code: "43", trunk: "0" }, ES: { code: "34", trunk: "" }, IT: { code: "39", trunk: "" },
  PL: { code: "48", trunk: "" }, SE: { code: "46", trunk: "0" }, FI: { code: "358", trunk: "0" }, NO: { code: "47", trunk: "" },
  DK: { code: "45", trunk: "" }, PT: { code: "351", trunk: "" }, JP: { code: "81", trunk: "0" }, KR: { code: "82", trunk: "0" },
  SG: { code: "65", trunk: "" }, MY: { code: "60", trunk: "0" }, TH: { code: "66", trunk: "0" }, VN: { code: "84", trunk: "0" },
  IN: { code: "91", trunk: "0" }, AU: { code: "61", trunk: "0" }, NZ: { code: "64", trunk: "0" }, BR: { code: "55", trunk: "0" },
};

/** Mobile country codes, the first three digits of a SIM's network. */
const NETWORKS: Record<string, string> = {
  460: "CN", 454: "HK", 455: "MO", 466: "TW", 310: "US", 311: "US", 312: "US", 313: "US", 316: "US", 302: "CA", 234: "GB", 235: "GB", 272: "IE", 262: "DE", 208: "FR", 204: "NL", 206: "BE",
  228: "CH", 232: "AT", 214: "ES", 222: "IT", 260: "PL", 240: "SE", 244: "FI", 242: "NO", 238: "DK", 268: "PT", 440: "JP", 441: "JP", 450: "KR", 525: "SG", 502: "MY", 520: "TH", 452: "VN",
  404: "IN", 405: "IN", 505: "AU", 530: "NZ", 724: "BR",
};
/** The country a SIM is from, by its network's code or its IMSI; "" for one not known here. */
export const countryOf = (network: string): string => NETWORKS[network.slice(0, 3)] ?? "";

/** What a phone can dial of `text`: its digits, *, # and a leading +. */
export function dialable(text: string): string {
  const kept = text.trim().replace(/^(tel|sms|smsto|mms|mmsto|callto):(\/\/)?/i, "").replace(/;.*$/, "").replace(/[^\d*#+]/g, "");
  return (kept.startsWith("+") ? "+" : "") + kept.replace(/\+/g, "");
}

/** Whether `text` is written as a number: nothing in it but what numbers are written with. */
export const looksDialable = (text: string) => /^[\d*#+()\-.\s]+$/.test(text) && /[\d*#]/.test(text);

/** Whether a number is a request to the network (*100#), not a call. */
export const isUssd = (number: string) => /^[*#][\d*#]*#$/.test(number);

/** One form for one number, whichever way it is written. `country`: the
 *  phone's own ("CN"), for numbers without a country in them. */
export function numberKey(number: string, country = "CN"): string {
  const digits = dialable(number);
  if (/[*#]/.test(digits)) return digits;
  if (digits.startsWith("+")) return digits;
  if (/^00[1-9]\d{6,}$/.test(digits)) return `+${digits.slice(2)}`;
  const home = COUNTRIES[country];
  if (!home || digits.length < 7) return digits;
  if (country === "CN") {
    // mobiles, and landlines with their area code; service numbers (10086, 95xxx, 106...) have no country
    if (/^1[3-9]\d{9}$/.test(digits)) return `+86${digits}`;
    if (/^0[1-9]\d{8,10}$/.test(digits)) return `+86${digits.slice(1)}`;
    if (/^861[3-9]\d{9}$/.test(digits)) return `+${digits}`;
    return digits;
  }
  if (home.code === "1") return /^1?[2-9]\d{9}$/.test(digits) ? `+1${digits.slice(-10)}` : digits;
  if (home.trunk && digits.startsWith(home.trunk)) return `+${home.code}${digits.slice(home.trunk.length)}`;
  return digits.length >= 8 ? `+${home.code}${digits}` : digits;
}

export const sameNumber = (a: string, b: string, country?: string) => a === b || (numberKey(a, country) === numberKey(b, country) && numberKey(a, country) !== "");

/** A number as one reads it: the home country's without its code, in groups. */
export function prettyNumber(number: string, country = "CN"): string {
  if (!looksDialable(number)) return number;
  const key = numberKey(number, country);
  if (country === "CN" && /^\+861\d{10}$/.test(key)) return key.slice(3).replace(/^(\d{3})(\d{4})(\d{4})$/, "$1 $2 $3");
  if (/^\+1\d{10}$/.test(key)) return key.replace(/^\+1(\d{3})(\d{3})(\d{4})$/, COUNTRIES[country]?.code === "1" ? "$1 $2 $3" : "+1 $1 $2 $3");
  if (/^\+861\d{10}$/.test(key)) return key.replace(/^\+86(\d{3})(\d{4})(\d{4})$/, "+86 $1 $2 $3");
  // a landline there: a code of two digits for the large cities, of three for the others
  const landline = country === "CN" && /^\+86(?:(10|2\d)(\d{4})|([3-9]\d\d)(\d{3,4}))(\d{4})$/.exec(key);
  if (landline) return `0${landline[1] ?? landline[3]} ${landline[2] ?? landline[4]} ${landline[5]}`;
  return dialable(number) || number;
}

/** The f9900's keys as digits: what a letter key has printed above it. */
const KEY_DIGITS: Record<string, string> = { w: "1", e: "2", r: "3", s: "4", d: "5", f: "6", z: "7", x: "8", c: "9", q: "#", a: "*", o: "+" };

/** `typed` read as the digits on the phone's keys, when every key has one: a number dialled without holding alt. */
export function keysAsNumber(typed: string): string | null {
  let out = "";
  for (const ch of typed.toLowerCase()) {
    const digit = /[\d*#+]/.test(ch) ? ch : KEY_DIGITS[ch];
    if (!digit) return null;
    out += digit;
  }
  return out || null;
}
