// The list of recent calls as Phone shows it. No framework imports: the tests
// read this.
import type { CallRecord } from "../../../daemon/protocol.ts";

/** A row of the list: the calls it stands for, and the last of them. */
export interface Group {
  ids: number[];
  record: CallRecord;
}
/** One number's calls of one kind on one day, that nothing came between, are one row. */
export function grouped(list: readonly CallRecord[], same: (a: string, b: string) => boolean, day: (seconds: number) => string): Group[] {
  const out: Group[] = [];
  for (const record of list) {
    const before = out.at(-1);
    if (before && before.record.kind === record.kind && same(before.record.number, record.number) && day(before.record.time) === day(record.time)) before.ids.push(record.id);
    else out.push({ ids: [record.id], record });
  }
  return out;
}
