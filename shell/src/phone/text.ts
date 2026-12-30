// Text laid out by hand: the shell's mono face has one advance (and full
// width for Chinese and the like), and a Text neither wraps nor ends in an
// ellipsis. No framework imports: the tests read this.

/** Whether a character takes a full em. */
export function wide(ch: string): boolean {
  const cp = ch.codePointAt(0)!;
  return (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f000 && cp <= 0x3ffff);
}
/** Joins to the character before it: nothing of its own to show. */
const silent = (ch: string) => /[\u200b-\u200d\ufe00-\ufe0f\u0300-\u036f]/.test(ch) || (ch >= "\u{1f3fb}" && ch <= "\u{1f3ff}");
/** The advance of a character in the mono face at `px`. */
export const advance = (ch: string, px: number) => (silent(ch) ? 0 : wide(ch) ? px : px * 0.6);
export const measure = (text: string, px: number) => [...text].reduce((w, ch) => w + advance(ch, px), 0);

/** What the package's fonts can draw: joiners, variation selectors and skin tones go. */
export const drawn = (text: string) => [...text].filter((ch) => !silent(ch) || /[\u0300-\u036f]/.test(ch)).join("");

/** One line of `text` no wider than `width`, with an ellipsis where it was cut. */
export function fit(text: string, width: number, px: number): string {
  const line = drawn(text.replace(/[\r\n\t]+/g, " "));
  if (!line || measure(line, px) <= width) return line;
  let out = "";
  let w = advance("…", px);
  for (const ch of line) {
    w += advance(ch, px);
    if (w > width) break;
    out += ch;
  }
  return `${out.trimEnd()}…`;
}

export interface Line {
  /** the index of its first character in [...text] */
  start: number;
  text: string;
  /** x of every character's left edge, and of the end */
  xs: number[];
}

/** what no line begins with, and what none ends with */
const NO_START = /[，。！？；：、）》」』】”’…,.!?;:)]/;
const NO_END = /[（《「『【“‘]/;

/** `chars` in lines no wider than `width`: at spaces, between Chinese characters, and inside a word only when it fills a line. */
export function wrap(chars: readonly string[], width: number, px: number): Line[] {
  const lines: Line[] = [];
  let start = 0;
  let xs = [0];
  /** where the line may end, as an index after the character */
  let brk = -1;
  const close = (end: number, next: number) => {
    lines.push({ start, text: chars.slice(start, end).join(""), xs: xs.slice(0, end - start + 1) });
    start = next;
    xs = [0];
    brk = -1;
  };
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    if (ch === "\n") {
      close(i, i + 1);
      continue;
    }
    const w = advance(ch, px);
    if (xs[xs.length - 1]! + w > width && i > start && ch !== " ") {
      // back to where a line may end; what is after it goes to the next one
      const end = brk > start ? brk : i;
      close(end, end);
      i = end - 1;
      continue;
    }
    xs.push(xs[xs.length - 1]! + w);
    const next = chars[i + 1] ?? "";
    if (ch === " " || (!NO_START.test(next) && !NO_END.test(ch) && (ch === "-" || wide(ch) || (next && wide(next))))) brk = i + 1;
  }
  close(chars.length, chars.length);
  return lines;
}

/** The line and x of the caret before character `at`. */
export function caretAt(lines: readonly Line[], at: number): { row: number; x: number } {
  let row = lines.length - 1;
  while (row > 0 && lines[row]!.start > at) row--;
  const line = lines[row]!;
  return { row, x: line.xs[Math.min(line.xs.length - 1, at - line.start)] ?? 0 };
}

/** Text one can do something with: a code to type elsewhere, links, numbers. */
export function findings(text: string): { codes: string[]; links: string[]; numbers: string[] } {
  const links = [...text.matchAll(/\bhttps?:\/\/[^\s<>"'，。；）】]+/gi)].map((m) => m[0].replace(/[.,;:!?)]+$/, ""));
  const rest = links.reduce((t, l) => t.replace(l, " "), text);
  const codes = /(code|otp|pin|passw|verif|验证码|校验码|动态码|驗證碼|代码)/i.test(rest) ? [...rest.matchAll(/(?<![\d+*.:-])\d{4,8}(?![\d.:-]\d|\d)/g)].map((m) => m[0]) : [];
  const numbers = [...rest.matchAll(/(?<![\w+])\+?\d[\d ()-]{6,16}\d(?!\w)/g)].map((m) => m[0]).filter((n) => {
    const digits = n.replace(/\D/g, "");
    return digits.length >= 8 && digits.length <= 15 && !codes.includes(n) && !/^\d{4}-\d{2}-\d{2}/.test(n);
  });
  return { codes: [...new Set(codes)].slice(0, 1), links: [...new Set(links)].slice(0, 2), numbers: [...new Set(numbers)].slice(0, 2) };
}
