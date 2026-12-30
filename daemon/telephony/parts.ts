// A text as the messages it goes out in. The f9900's modem manager sends one
// SMS a call and cuts what does not fit, without a word (160 characters of
// the GSM alphabet, 70 of any other): so the daemon cuts first, where it
// hurts least, and sends every part. No imports: the shell counts with this.

const GSM =
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";
const BASIC = new Set(GSM);

/** The characters one message holds: 160 when all are the GSM alphabet's, else 70 (UTF-16 units). */
export const roomFor = (text: string) => ([...text].every((ch) => BASIC.has(ch)) ? 160 : 70);

/** `text` in parts that each fit one message: cut at a space or a line's end
 *  in the last quarter of a part, else between two characters. */
export function smsParts(text: string): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest) {
    const room = roomFor(rest);
    if (rest.length <= room) {
      parts.push(rest);
      break;
    }
    // a later part may be all GSM where the whole is not: each part is measured by itself
    let end = room;
    if (room === 70) {
      const plain = [...rest.slice(0, 160)].findIndex((ch) => !BASIC.has(ch));
      if (plain > 70) end = plain;
      else if (plain < 0) end = 160;
    }
    const space = Math.max(rest.lastIndexOf(" ", end), rest.lastIndexOf("\n", end - 1));
    let cut = space >= end * 0.75 ? space + 1 : end;
    // not inside a surrogate pair
    if (/[\uD800-\uDBFF]/.test(rest[cut - 1]!) && cut < rest.length) cut--;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  return parts.map((p) => p.replace(/ $/, "")).filter(Boolean);
}
