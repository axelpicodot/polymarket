import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { ServerDeps } from '../server.js';
import { notFound, unauthorized } from '../errors.js';
import { issueApiKey, listApiKeys, revokeAccountApiKey } from '../auth.js';
import { uuidSchema } from '../schemas.js';

const createKeySchema = z.object({ label: z.string().min(1).max(200).optional() });

export function registerKeyRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.get('/v1/keys', async (req, reply) => {
    if (!req.auth) throw unauthorized();
    const keys = await listApiKeys(deps.db, req.auth.accountId);
    // Prefix, label and dates only. Nothing here can authenticate anything.
    return reply.send({
      items: keys.map((k) => ({
        id: k.id,
        key_prefix: k.keyPrefix,
        label: k.label,
        revoked_at: k.revokedAt?.toISOString() ?? null,
        created_at: k.createdAt.toISOString(),
        current: k.id === req.auth?.keyId,
      })),
    });
  });

  app.post('/v1/keys', async (req, reply) => {
    if (!req.auth) throw unauthorized();
    const body = createKeySchema.parse(req.body ?? {});
    const issued = await issueApiKey(deps.db, req.auth.accountId, body.label);

    req.log.info({ key_id: issued.id, key_prefix: issued.prefix }, 'api key issued');
    // The secret half appears in this response and nowhere else, ever.
    return reply.status(201).send({ id: issued.id, key_prefix: issued.prefix, key: issued.key });
  });

  app.post<{ Params: { id: string } }>('/v1/keys/:id/revoke', async (req, reply) => {
    if (!req.auth) throw unauthorized();
    const id = uuidSchema.parse(req.params.id);

    const revoked = await revokeAccountApiKey(deps.db, req.auth.accountId, id);
    if (!revoked) throw notFound('no such active key on this account');

    req.log.info({ key_id: id }, 'api key revoked');
    return reply.send({ id, revoked: true });
  });
}
