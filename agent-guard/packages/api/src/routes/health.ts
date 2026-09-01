import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ServerDeps } from '../server.js';

export function registerHealthRoute(app: FastifyInstance, deps: ServerDeps): void {
  app.get('/health', async (_req, reply) => {
    try {
      await deps.db.execute(sql`SELECT 1`);
    } catch {
      // A guard that cannot reach its own audit log is not healthy: it could
      // still answer, but it could no longer prove what it answered.
      return reply.status(503).send({ status: 'degraded', database: 'unreachable' });
    }
    return reply.send({ status: 'ok', database: 'ok' });
  });
}
