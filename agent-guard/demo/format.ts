/**
 * Small terminal formatting helpers for the demo output.
 *
 * The escape byte is built with fromCharCode rather than embedded, so the
 * source file stays free of control characters.
 */
const ESC = String.fromCharCode(27);

export const BOLD = `${ESC}[1m`;
export const DIM = `${ESC}[2m`;
export const RESET = `${ESC}[0m`;

export const VERDICT_COLOUR = {
  allow: `${ESC}[32m`,
  block: `${ESC}[31m`,
  escalate: `${ESC}[33m`,
} as const;

export function heading(text: string): void {
  console.log(`\n${BOLD}${text}${RESET}\n${'-'.repeat(text.length)}`);
}

export function note(text: string): void {
  console.log(`${DIM}${text}${RESET}`);
}
