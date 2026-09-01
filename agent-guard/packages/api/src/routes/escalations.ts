import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ServerDeps } from '../server.js';
import { conflict, notFound, unauthorized } from '../errors.js';
import { listEscalationsQuerySchema, resolveEscalationBodySchema, uuidSchema } from '../schemas.js';
import { findAgentById } from '../services/agents.js';
import { getDecision } from '../services/decisions.js';
import {
  effectiveVerdict,
  getEscalation,
  listEscalations,
  resolveEscalation,
} from '../services/escalations.js';

export function registerEscalationRoutes(app: FastifyInstance, deps: ServerDeps): void {
  const clock = () => (deps.clock ?? (() => new Date()))();

  type ResolveRequest = FastifyRequest<{ Params: { id: string } }>;

  async function resolve(
    req: ResolveRequest,
    reply: FastifyReply,
    status: 'approved' | 'rejected',
  ): Promise<unknown> {
    if (!req.auth) throw unauthorized();
    const id = uuidSchema.parse(req.params.id);
    const body = resolveEscalationBodySchema.parse(req.body);

    const escalation = await getEscalation(deps.db, id);
    if (!escalation) throw notFound('no such escalation');

    const decision = await getDecision(deps.db, escalation.decisionId);
    if (!decision) throw notFound('no such escalation');
    const owner = await findAgentById(deps.db, decision.agentId, req.auth.accountId);
    if (!owner) throw notFound('no such escalation');

    const outcome = await resolveEscalation(deps.db, id, status, body.resolved_by, clock());
    if (!outcome.ok) {
      if (outcome.reason === 'not-found') throw notFound('no such escalation');
      if (outcome.reason === 'expired') {
        // The deadline has passed, so the policy default has already decided.
        // Accepting a late answer would rewrite a decision that was made.
        const current = await getEscalation(deps.db, id);
        throw conflict(
          'escalation_expired',
          `escalation expired; the policy default applied: ${current ? effectiveVerdict(current) : 'block'}`,
        );
      }
      throw conflict('escalation_already_resolved', 'escalation has already been answered');
    }

    req.log.info(
      { escalation_id: id, decision_id: escalation.decisionId, status, resolved_by: body.resolved_by },
      'escalation resolved',
    );

    return reply.send({
      escalation_id: outcome.escalation.id,
      decision_id: outcome.escalation.decisionId,
      status: outcome.escalation.status,
      verdict: effectiveVerdict(outcome.escalation),
      resolved_by: outcome.escalation.resolvedBy,
      resolved_at: outcome.escalation.resolvedAt?.toISOString() ?? null,
    });
  }

  app.post<{ Params: { id: string } }>('/v1/escalations/:id/approve', (req, reply) =>
    resolve(req, reply, 'approved'),
  );
  app.post<{ Params: { id: string } }>('/v1/escalations/:id/reject', (req, reply) =>
    resolve(req, reply, 'rejected'),
  );

  app.get('/v1/escalations', async (req, reply) => {
    if (!req.auth) throw unauthorized();
    const query = listEscalationsQuerySchema.parse(req.query ?? {});

    const rows = await listEscalations(deps.db, req.auth.accountId, query.status, query.limit);
    return reply.send({
      items: rows.map((e) => ({
        escalation_id: e.id,
        decision_id: e.decisionId,
        agent_id: e.agentId,
        status: e.status,
        verdict: effectiveVerdict(e),
        declared_intent: e.declaredIntent,
        usd_value: e.usdValue === null ? null : Number(e.usdValue),
        violations: e.violations,
        expires_at: e.expiresAt.toISOString(),
        on_timeout: e.onTimeout,
        created_at: e.createdAt.toISOString(),
        resolved_by: e.resolvedBy,
        resolved_at: e.resolvedAt?.toISOString() ?? null,
      })),
    });
  });

  app.get<{ Params: { id: string } }>('/v1/escalations/:id', async (req, reply) => {
    if (!req.auth) throw unauthorized();
    const id = uuidSchema.parse(req.params.id);

    const escalation = await getEscalation(deps.db, id);
    if (!escalation) throw notFound('no such escalation');

    const decision = await getDecision(deps.db, escalation.decisionId);
    if (!decision) throw notFound('no such escalation');
    const owner = await findAgentById(deps.db, decision.agentId, req.auth.accountId);
    if (!owner) throw notFound('no such escalation');

    return reply.send({
      escalation_id: escalation.id,
      decision_id: escalation.decisionId,
      status: escalation.status,
      verdict: effectiveVerdict(escalation),
      expires_at: escalation.expiresAt.toISOString(),
      on_timeout: escalation.onTimeout,
      resolved_by: escalation.resolvedBy,
      resolved_at: escalation.resolvedAt?.toISOString() ?? null,
    });
  });
}
