import type { GuardResult, UnsignedTx } from './types.js';

export class GuardConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GuardConfigurationError';
  }
}

/** The guard said no. */
export class GuardBlockedError extends Error {
  constructor(
    readonly result: GuardResult,
    readonly transaction: UnsignedTx,
  ) {
    super(
      `transaction blocked by agent-guard: ${
        result.violations.map((v) => `${v.rule} — ${v.message}`).join('; ') || 'no reason given'
      }`,
    );
    this.name = 'GuardBlockedError';
  }
}

/** A human was asked and either refused or never answered. */
export class GuardEscalationDeniedError extends Error {
  constructor(
    readonly result: GuardResult,
    readonly reason: 'rejected' | 'expired' | 'timeout',
  ) {
    super(`transaction not approved by agent-guard (${reason})`);
    this.name = 'GuardEscalationDeniedError';
  }
}

/** The guard could not be reached and failMode is 'closed'. */
export class GuardUnavailableError extends Error {
  readonly transportError: Error;

  constructor(transportError: Error) {
    super(`agent-guard is unreachable and failMode is "closed": ${transportError.message}`);
    this.name = 'GuardUnavailableError';
    this.transportError = transportError;
  }
}
