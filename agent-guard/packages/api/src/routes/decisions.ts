import type { FastifyInstance } from 'fastify';
import type { ServerDeps } from '../server.js';
import { badRequest, notFound, unauthorized } from '../errors.js';
import { listDecisionsQuerySchema, uuidSchema } from '../schemas.js';
import { findAgent, findAgentById } from '../services/agents.js';
import { decodeCursor, getDecision, listDecisions, type StoredDecision } from '../services/decisions.js';

function present(row: StoredDecision) {
  return {
    decision_id: row.id,
    verdict: row.verdict,
    violations: row.violations,
    simulation: row.simulation,
    transaction: row.transaction,
    declared_intent: row.declaredIntent,
    trace_id: row.traceId,
    usd_value: row.usdValue === null ? null : Number(row.usdValue),
    policy_id: row.policyId,
    // The state the verdict was computed against, kept so the decision can be
    // replayed rather than merely re-run.
    spend_state: row.spendState,
    created_at: row.createdAt.toISOString(),
  };
}

export function registerDecisionRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.get('/v1/decisions', async (req, reply) => {
    if (!req.auth) throw unauthorized();
    const query = listDecisionsQuerySchema.parse(req.query);

    const agent = await findAgent(deps.db, req.auth.accountId, query.agent_id);
    if (!agent) throw notFound(`no agent "${query.agent_id}" on this account`);

    const cursor = query.cursor ? decodeCursor(query.cursor) : undefined;
    if (query.cursor && !cursor) throw badRequest('invalid_cursor', 'cursor is not a valid pagination token');

    const page = await listDecisions(deps.db, {
      agentUuid: agent.id,
      limit: query.limit,
      ...(cursor ? { cursor } : {}),
    });

    return reply.send({ items: page.items.map(present), next_cursor: page.nextCursor });
  });

  app.get<{ Params: { id: string } }>('/v1/decisions/:id', async (req, reply) => {
    if (!req.auth) throw unauthorized();
    const id = uuidSchema.parse(req.params.id);

    const row = await getDecision(deps.db, id);
    if (!row) throw notFound('no such decision');

    // A decision belongs to an agent, an agent to an account: never serve one
    // across that boundary. Answering 404 rather than 403 also avoids
    // confirming that somebody else's decision id exists.
    const owner = await findAgentById(deps.db, row.agentId, req.auth.accountId);
    if (!owner) throw notFound('no such decision');

    return reply.send(present(row));
  });
}
