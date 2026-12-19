/** The text of a DM. No imports: the dashboard (web/) uses this too, for its preview. */

/** Instagram's message text limit. */
export const MAX_DM_CHARS = 1000;

/** Meta asks automated messages to say what they are (its Messenger Platform policy). */
export const DM_FOOTER = "Sent automatically";
export const FOOTER_CHARS = DM_FOOTER.length + 2;

/**
 * The DM as it is sent, and as every preview shows it. A text with no room left for the
 * footer goes without it, rather than not at all.
 */
export function withFooter(saved: string, on: boolean): string {
  const text = saved.trim(); // the admin API stores spaces around it
  return on && text && text.length + FOOTER_CHARS <= MAX_DM_CHARS ? `${text}\n\n${DM_FOOTER}` : text;
}
