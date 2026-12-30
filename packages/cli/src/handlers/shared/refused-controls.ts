/**
 * The optional request fields a connection has refused as fields, so that the
 * next request leaves them out instead of paying for the same refusal again.
 *
 * Only a refusal of the FIELD is kept. A refused value says nothing about the
 * next request's value. The memory lives as long as the process: a provider can
 * start to accept a field, and a new process asks again.
 */
const refusedByConnection = new Map<string, Set<string>>();

/** The JSON pointers of the fields this connection has refused. */
export function refusedControls(connectionKey: string): readonly string[] {
  return [...(refusedByConnection.get(connectionKey) ?? [])];
}

export function rememberRefusedControl(connectionKey: string, pointer: string): void {
  const known = refusedByConnection.get(connectionKey);
  if (known) known.add(pointer);
  else refusedByConnection.set(connectionKey, new Set([pointer]));
}

/** Test-only: forget every refusal. */
export function _resetRefusedControlsForTest(): void {
  refusedByConnection.clear();
}
