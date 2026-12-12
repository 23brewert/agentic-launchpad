/** A placement trait as the API accepts it: lower case letters, digits, dots, colons and dashes. */
export const TRAIT = /^[a-z0-9]([-a-z0-9.:]{0,61}[a-z0-9])?$/;

/** Splits what an admin typed into traits, and lists the ones the API would refuse. */
export function parseTraits(text: string): { traits: string[]; invalid: string[] } {
  const words = text
    .split(/[\s,]+/)
    .map((w) => w.trim())
    .filter(Boolean);
  const traits = [...new Set(words.filter((w) => TRAIT.test(w)))].sort();
  const invalid = words.filter((w) => !TRAIT.test(w));
  return { traits, invalid };
}

/** A price for a dialog field: empty when unset, otherwise the number as typed. */
export function priceText(value: number | undefined): string {
  return value === undefined ? "" : String(value);
}
