import type { FastifyInstance } from 'fastify';
import type { ServerDeps } from '../server.js';
import { unauthorized } from '../errors.js';
import { listAgents } from '../services/agents.js';

export function registerAgentRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.get('/v1/agents', async (req, reply) => {
    if (!req.auth) throw unauthorized();
    const agents = await listAgents(deps.db, req.auth.accountId);
    return reply.send({
      items: agents.map((a) => ({
        agent_id: a.agentId,
        wallet_address: a.walletAddress,
        chain_id: a.chainId,
        active_policy_version: a.activePolicyVersion,
        decision_count: a.decisionCount,
        last_decision_at: a.lastDecisionAt?.toISOString() ?? null,
      })),
    });
  });
}
