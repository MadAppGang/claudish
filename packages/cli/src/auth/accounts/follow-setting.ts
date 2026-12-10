/**
 * Whether automatic follow is on (the setting and the account count alone), and a refusal's text
 * made printable: a display may read both (`usage claude`'s follow lines) without importing the
 * follow's switching code.
 */

/** Is automatic follow on for this many accounts with this setting? */
export function followEnabled(follow: "on" | "off" | undefined, accounts: number): boolean {
  return follow !== "off" && accounts >= 2;
}

/** C0 and C1 control characters removed (tab, newline and carriage return become a space). */
export function printableReason(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the control characters are the target
  return text.replace(/[\t\n\r]/gu, " ").replace(/[\u0000-\u001f\u007f-\u009f]/gu, "");
}
