// THE ORDER OF TEXT THAT THE GATEWAY SORTS ITSELF (docs/specs/the-npm-install-behaves-as-the-container-did.md,
// acceptance 1). A compare with no locale (a bare localeCompare, a collator made without one) takes the machine's language
// (LANG, LC_ALL): on a Swedish machine "Å" sorts after "z", and a start at login, which has no language, sorts
// otherwise than a start from a terminal. The container had no language, and Node then sorts as `en-US`. So
// every sort of the gateway names that locale, here; src/core/text-order.test.ts fails on a bare one in src/.

const COLLATOR = new Intl.Collator("en-US");

/** Compare two strings as the container did, whatever the machine's language. */
export function compareText(a: string, b: string): number {
  return COLLATOR.compare(a, b);
}
