// The final Submit is held against the bid's last pack (Ray 2026-12-28: "Verify we didn't lose anything"): the older
// tender app let no bid go in while a must was open. Here the owner decides, so what is open has to stand on the card that
// they approve; a Submit that leaves it out stays locked. For a bid sent by email the pack itself says it on its first page.
import { plain } from "./tender-forms.js";

/** The lines of the last pack that the card didn't name. The paper's or fact's name is enough. */
export const notNamed = (open: readonly string[], named: readonly string[]): string[] =>
  open.filter((o) => {
    const what = plain(o.split(":")[0] ?? o);
    return !named.some((n) => plain(n).includes(what));
  });

/** Why a Submit stays locked, or undefined when it may go. `open` is null for a bid that never had a pack. */
export function staysLocked(open: readonly string[] | null, named: unknown, slugGiven: boolean): string | undefined {
  if (!open) return undefined;
  if (!slugGiven) return "Say which bid this is: slug is the source in the accepted brief. Submit stays locked. Nothing was handed in.";
  const left = notNamed(open, Array.isArray(named) ? named.map(String) : []);
  if (!left.length) return undefined;
  return `The owner's card didn't say what this bid still misses, so Submit stays locked: ${left.join("; ")}. Put that right and make the pack again with tenders_pack, or call tenders_submit again with these lines in still_open, so that the owner decides knowing it. Nothing was handed in.`;
}
