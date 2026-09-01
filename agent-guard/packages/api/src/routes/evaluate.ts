import type { FastifyInstance } from 'fastify';
import type { ServerDeps } from '../server.js';
import { evaluateBodySchema, toUnsignedTx } from '../schemas.js';
import { HttpError, unauthorized } from '../errors.js';
import { evaluateTransaction } from '../services/evaluation.js';

export function registerEvaluateRoute(
  app: FastifyInstance,
  deps: ServerDeps & { track?: (p: Promise<unknown>) => void },
): void {
  app.post('/v1/evaluate', async (req, reply) => {
    if (!req.auth) throw unauthorized();
    const body = evaluateBodySchema.parse(req.body);

    const outcome = await evaluateTransaction(
      {
        db: deps.db,
        simulator: deps.simulator,
        ...(deps.clock ? { clock: deps.clock } : {}),
        webhookSecret: deps.webhookSecret,
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        ...(deps.track ? { track: deps.track } : {}),
      },
      {
        accountId: req.auth.accountId,
        agentId: body.agent_id,
        transaction: toUnsignedTx(body.transaction),
        intent: body.context?.intent,
        traceId: body.context?.trace_id,
      },
    );

    if (!outcome.ok) throw new HttpError(outcome.status, outcome.code, outcome.message);

    req.log.info(
      {
        decision_id: outcome.decisionId,
        agent_id: body.agent_id,
        verdict: outcome.decision.verdict,
        rules: outcome.decision.violations.map((v) => v.rule),
        policy_version: outcome.policyVersion,
        trace_id: body.context?.trace_id,
      },
      'evaluated transaction',
    );

    return reply.status(200).send({
      decision_id: outcome.decisionId,
      verdict: outcome.decision.verdict,
      violations: outcome.decision.violations,
      simulation: outcome.decision.simulation,
      evaluated_at: outcome.decision.evaluatedAt,
      policy_version: outcome.policyVersion,
      escalation_id: outcome.escalationId,
    });
  });
}
