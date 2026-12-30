/**
 * The environment variables this process filled itself with a key from a vault.
 *
 * A key read from the macOS Keychain or from 1Password is written into
 * `process.env`, so that a child process inherits it and asks no vault. Once there it
 * looks like a variable the user exported. This record tells the two apart. It holds
 * names only.
 *
 * It is not `isOpHydratedVar`: that one names every variable 1Password answered for,
 * also one the user exported and claudish left alone.
 */
const filled = new Set<string>();

/** Write a vault key into `process.env` for this process and its children. */
export function fillFromVault(envVar: string, value: string): void {
  process.env[envVar] = value;
  filled.add(envVar);
}

export function isFilledFromVault(envVar: string): boolean {
  return filled.has(envVar);
}

/** Test seam: forget what was filled. */
export function __resetVaultFilledVarsForTests(): void {
  filled.clear();
}
