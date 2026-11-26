/**
 * Tiny event bus for automatic call recovery.
 *
 * The view controller owns the start/end call logic and registers itself as
 * the recovery handler. Other hooks (agent failure detection, room disconnect
 * listeners) request a recovery without needing a React context dependency.
 */
type RecoveryHandler = (reason: string) => void;

let handler: RecoveryHandler | null = null;

export function setSessionRecoveryHandler(fn: RecoveryHandler | null): void {
  handler = fn;
}

export function requestSessionRecovery(reason: string): void {
  handler?.(reason);
}
