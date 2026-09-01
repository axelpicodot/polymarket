import type { NamedRule } from './types.js';
import { simulationSuccess } from './simulation-success.js';
import { perTransactionCap } from './per-transaction-cap.js';
import { rollingWindowCap } from './rolling-window-cap.js';
import { recipientAllowlist } from './recipient-allowlist.js';
import { recipientDenylist } from './recipient-denylist.js';
import { contractAllowlist } from './contract-allowlist.js';
import { unlimitedApproval } from './unlimited-approval.js';
import { approvalCap } from './approval-cap.js';
import { firstInteraction } from './first-interaction.js';
import { netOutflow } from './net-outflow.js';

/** Evaluation order is presentation order only — no rule depends on another. */
export const RULES: readonly NamedRule[] = [
  simulationSuccess,
  perTransactionCap,
  rollingWindowCap,
  recipientAllowlist,
  recipientDenylist,
  contractAllowlist,
  unlimitedApproval,
  approvalCap,
  firstInteraction,
  netOutflow,
];

export {
  simulationSuccess,
  perTransactionCap,
  rollingWindowCap,
  recipientAllowlist,
  recipientDenylist,
  contractAllowlist,
  unlimitedApproval,
  approvalCap,
  firstInteraction,
  netOutflow,
};
export * from './types.js';
export { COUNTERPART_RATIO } from './net-outflow.js';
