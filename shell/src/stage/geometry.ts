// The stage's card: Omarchy's menu, the bar's panels and the theme picker
// open in one card over the windows, as Omarchy's launcher does on a
// desktop: centred under the bar, the windows and the wallpaper around it.
// Card components draw in their own coordinates, CARD_W x CARD_H.
import { BAR_H, CARD_HEADER_H, CARD_ROW_H, F9900, STAGE_H, STAGE_W } from "../screen.ts";

export const CARD_W = Math.min(360, STAGE_W - 24);
export const CARD_H = Math.min(296, STAGE_H - BAR_H - 8);
/** how many of the card's rows show at once */
export const CARD_ROWS = Math.floor((CARD_H - CARD_HEADER_H - 2) / CARD_ROW_H);
/** the card's own box and the rule under its header (classes.ts has the RG DS Plus's) */
export const CARD_BOX = { width: CARD_W, height: CARD_H };
export const CARD_RULE = { insetT: CARD_HEADER_H - 1, width: CARD_W - 16 };
export const CARD_X = Math.round((STAGE_W - CARD_W) / 2);
/** The key sheet and the QR code's sheet: 12 points from the sides and
 *  the bottom, 24 from the top (488 x 348 on the RG DS Plus). */
export const SHEET_W = STAGE_W - 24;
export const SHEET_H = STAGE_H - BAR_H - 18;
/** centred in the points under the bar (366 on the RG DS Plus) */
export const CARD_Y = BAR_H + Math.round((STAGE_H - BAR_H - CARD_H) / 2);
/** The image picker's card. The f9900's card fills its small stage, and the
 *  picker previews on the wallpaper: there it is three rows at the bottom. */
export const PICKER_ROWS = F9900 ? 3 : CARD_ROWS;
export const PICKER_H = F9900 ? CARD_HEADER_H + PICKER_ROWS * CARD_ROW_H + 4 : CARD_H;
export const PICKER_Y = F9900 ? STAGE_H - PICKER_H - 6 : CARD_Y;
