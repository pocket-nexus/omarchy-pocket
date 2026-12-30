// A text field's text and caret, as signals, and the keys that change them.
import { createSignal } from "solid-js";

export interface Edit {
  chars: () => readonly string[];
  cursor: () => number;
  text: () => string;
  set(text: string): void;
  insert(text: string): void;
  move(at: number): void;
  /** Whether the key did something here; one that did not is the page's. */
  key(name: string): boolean;
}

/** `changed` hears every edit; `max`: characters it holds; `allow`: what may be typed */
export function createEdit(changed: () => void = () => {}, max = 4000, allow: (ch: string) => boolean = (ch) => ch >= " "): Edit {
  const [chars, setChars] = createSignal<readonly string[]>([]);
  const [cursor, setCursor] = createSignal(0);
  const put = (list: readonly string[], at: number) => {
    setChars(list);
    setCursor(at);
    changed();
  };
  const line = (at: number) => {
    const list = chars();
    let [start, end] = [at, at];
    while (start > 0 && list[start - 1] !== "\n") start--;
    while (end < list.length && list[end] !== "\n") end++;
    return { start, end };
  };
  return {
    chars,
    cursor,
    text: () => chars().join(""),
    set(text) {
      const list = [...text];
      put(list, list.length);
    },
    insert(text) {
      const add = [...text.replace(/\r\n?/g, "\n")].filter(allow).slice(0, max - chars().length);
      if (!add.length) return;
      const at = cursor();
      put([...chars().slice(0, at), ...add, ...chars().slice(at)], at + add.length);
    },
    move: (at) => void setCursor(Math.max(0, Math.min(chars().length, at))),
    key(name) {
      const [list, at] = [chars(), cursor()];
      switch (name) {
        case "Backspace":
          if (!at) return false;
          put([...list.slice(0, at - 1), ...list.slice(at)], at - 1);
          return true;
        case "Delete":
          if (at >= list.length) return false;
          put([...list.slice(0, at), ...list.slice(at + 1)], at);
          return true;
        case "Left":
        case "Right": {
          const to = at + (name === "Left" ? -1 : 1);
          if (to < 0 || to > list.length) return false;
          setCursor(to);
          return true;
        }
        case "Home":
        case "End": {
          const to = name === "Home" ? line(at).start : line(at).end;
          setCursor(to);
          return list.length > 0;
        }
        default:
          return false;
      }
    },
  };
}
