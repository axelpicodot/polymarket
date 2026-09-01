import type { FastifyInstance } from 'fastify';
import { parsePolicy, parsePolicyObject, PolicyValidationError, type Address } from '@agent-guard/core';
import type { ServerDeps } from '../server.js';
import { badRequest, notFound, unauthorized } from '../errors.js';
import { createPolicyBodySchema } from '../schemas.js';
import { ensureAgent, findAgent } from '../services/agents.js';
import { getActivePolicy, listPolicyVersions, publishPolicy } from '../services/policies.js';

function parseSubmitted(body: { yaml?: string; document?: Record<string, unknown> }) {
  try {
    return body.yaml !== undefined ? parsePolicy(body.yaml) : parsePolicyObject(body.document);
  } catch (err) {
    if (err instanceof PolicyValidationError) {
      throw badRequest('invalid_policy', err.message, err.issues);
    }
    throw err;
  }
}

export function registerPolicyRoutes(app: FastifyInstance, deps: ServerDeps): void {
  /**
   * Publishing a policy always creates a new version. There is no route that
   * mutates one in place, by design: a stored decision names the version that
   * produced it, and that reference has to stay meaningful for ever.
   */
  const publish = async (agentIdFromPath: string | undefined, body: unknown, accountId: string) => {
    const parsedBody = createPolicyBodySchema.parse(body);
    const policy = parseSubmitted(parsedBody);

    const agentId = agentIdFromPath ?? parsedBody.agent_id ?? policy.agent_id;
    if (agentIdFromPath && policy.agent_id !== agentIdFromPath) {
      throw badRequest(
        'agent_mismatch',
        `policy declares agent "${policy.agent_id}" but was published under "${agentIdFromPath}"`,
      );
    }

    const existing = await findAgent(deps.db, accountId, agentId);
    const wallet = (policy.wallet_address ?? parsedBody.wallet_address ?? existing?.walletAddress) as
      | Address
      | undefined;
    if (!wallet) {
      throw badRequest(
        'wallet_required',
        'first publication must pin the agent wallet (policy wallet_address, or wallet_address in the body)',
      );
    }
    if (existing && existing.walletAddress.toLowerCase() !== wallet.toLowerCase()) {
      throw badRequest('wallet_immutable', `agent "${agentId}" is already bound to ${existing.walletAddress}`);
    }

    const agent = await ensureAgent(deps.db, accountId, agentId, wallet, policy.chain_id);
    const row = await publishPolicy(deps.db, agent.id, policy);
    return { agent, row };
  };

  app.post('/v1/policies', async (req, reply) => {
    if (!req.auth) throw unauthorized();
    const { agent, row } = await publish(undefined, req.body, req.auth.accountId);
    return reply.status(201).send({
      agent_id: agent.agentId,
      wallet_address: agent.walletAddress,
      version: row.version,
      active: row.active,
      created_at: row.createdAt.toISOString(),
      document: row.document,
    });
  });

  app.put<{ Params: { agent_id: string } }>('/v1/policies/:agent_id', async (req, reply) => {
    if (!req.auth) throw unauthorized();
    const { agent, row } = await publish(req.params.agent_id, req.body, req.auth.accountId);
    return reply.status(200).send({
      agent_id: agent.agentId,
      wallet_address: agent.walletAddress,
      version: row.version,
      active: row.active,
      created_at: row.createdAt.toISOString(),
      document: row.document,
    });
  });

  app.get<{ Params: { agent_id: string } }>('/v1/policies/:agent_id', async (req, reply) => {
    if (!req.auth) throw unauthorized();

    const agent = await findAgent(deps.db, req.auth.accountId, req.params.agent_id);
    if (!agent) throw notFound(`no agent "${req.params.agent_id}" on this account`);

    const active = await getActivePolicy(deps.db, agent.id);
    if (!active) throw notFound(`agent "${req.params.agent_id}" has no active policy`);

    const versions = await listPolicyVersions(deps.db, agent.id);
    return reply.send({
      agent_id: agent.agentId,
      wallet_address: agent.walletAddress,
      chain_id: agent.chainId,
      version: active.version,
      document: active.document,
      created_at: active.createdAt.toISOString(),
      versions: versions.map((v) => ({
        version: v.version,
        active: v.active,
        created_at: v.createdAt.toISOString(),
      })),
    });
  });
}
