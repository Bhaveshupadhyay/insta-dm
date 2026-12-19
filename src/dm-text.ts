/** The text of a DM. No imports: the dashboard (web/) uses this too, for its preview. */

/** Instagram's message text limit. */
export const MAX_DM_CHARS = 1000;

/** Meta asks automated messages to say what they are (its Messenger Platform policy). */
export const DM_FOOTER = "Sent automatically";
const FOOTER_CHARS = DM_FOOTER.length + 2;

/** How long a saved DM can be, so that the footer, when it is on, still fits. */
export const dmRoom = (footer: boolean) => MAX_DM_CHARS - (footer ? FOOTER_CHARS : 0);

/**
 * The DM as it is sent, and as every preview shows it. A text with no room left for the
 * footer goes without it, rather than not at all.
 */
export function withFooter(saved: string, on: boolean): string {
  const text = saved.trim(); // the admin API stores spaces around it
  return on && text && text.length <= dmRoom(on) ? `${text}\n\n${DM_FOOTER}` : text;
}
