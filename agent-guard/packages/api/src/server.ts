/**
 * The HTTP surface.
 *
 * Composition happens in main.ts; this file only knows how to wire a set of
 * already-built dependencies into a Fastify instance, which is what makes the
 * whole API testable against a mock simulator.
 */
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { ZodError } from 'zod';
import type { Simulator } from '@agent-guard/simulator';
import { parseKey, verifyApiKey, type AuthenticatedKey } from './auth.js';
import type { Database } from './db/client.js';
import { HttpError, unauthorized } from './errors.js';
import { registerEvaluateRoute } from './routes/evaluate.js';
import { registerDecisionRoutes } from './routes/decisions.js';
import { registerPolicyRoutes } from './routes/policies.js';
import { registerEscalationRoutes } from './routes/escalations.js';
import { registerHealthRoute } from './routes/health.js';
import { registerAgentRoutes } from './routes/agents.js';
import { registerKeyRoutes } from './routes/keys.js';

declare module 'fastify' {
  interface FastifyRequest {
    auth?: AuthenticatedKey;
  }
}

export interface ServerDeps {
  db: Database;
  simulator: Simulator;
  clock?: () => Date;
  webhookSecret?: string | undefined;
  fetchImpl?: typeof fetch;
  logLevel?: string;
  rateLimit?: { max: number; windowMs: number };
}

export interface GuardServer {
  app: FastifyInstance;
  /** resolves once every background task started by a request has settled */
  drain(): Promise<void>;
}

export async function buildServer(deps: ServerDeps): Promise<GuardServer> {
  const background = new Set<Promise<unknown>>();
  const track = (promise: Promise<unknown>): void => {
    background.add(promise);
    void promise.finally(() => background.delete(promise));
  };

  const app = Fastify({
    logger: {
      level: deps.logLevel ?? 'info',
      // Addresses and amounts are the point of the audit trail. Credentials and
      // signatures must never reach a log line.
      redact: {
        paths: [
          'req.headers.authorization',
          'req.headers.cookie',
          'headers.authorization',
          'body.apiKey',
          'body.api_key',
          'body.privateKey',
          'body.signature',
        ],
        censor: '[redacted]',
      },
      serializers: {
        req: (req: FastifyRequest) => ({ method: req.method, url: req.url, id: req.id }),
      },
    },
    bodyLimit: 1_000_000,
  });

  await app.register(rateLimit, {
    global: true,
    max: deps.rateLimit?.max ?? 120,
    timeWindow: deps.rateLimit?.windowMs ?? 60_000,
    // Per key, not per IP: several agents behind one NAT must not throttle each
    // other. The prefix is read straight from the header rather than from
    // req.auth, so the limiter also covers requests whose key never verifies —
    // otherwise credential stuffing would be the one unthrottled path.
    keyGenerator: (req: FastifyRequest) => {
      const header = req.headers.authorization;
      const presented = header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : undefined;
      const parsed = presented ? parseKey(presented) : null;
      return parsed ? `key:${parsed.prefix}` : `ip:${req.ip}`;
    },
  });

  // Authentication runs at preValidation, not onRequest, so that the rate
  // limiter's own onRequest hook sees every request — including the ones whose
  // key never verifies. Otherwise credential stuffing is the one unthrottled
  // path into the service.
  app.addHook('preValidation', async (req) => {
    if (req.url === '/health' || req.url.startsWith('/health?')) return;

    const header = req.headers.authorization;
    const presented = header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : undefined;
    if (!presented) throw unauthorized();

    const auth = await verifyApiKey(deps.db, presented);
    if (!auth) throw unauthorized();
    req.auth = auth;
  });

  app.setErrorHandler((error, req, reply) => {
    if (error instanceof HttpError) {
      return reply.status(error.status).send({ error: error.code, message: error.message, detail: error.detail });
    }
    if (error instanceof ZodError) {
      return reply.status(400).send({
        error: 'invalid_request',
        message: 'request body failed validation',
        detail: error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    if ((error as { statusCode?: number }).statusCode === 429) {
      return reply.status(429).send({ error: 'rate_limited', message: 'too many requests for this API key' });
    }
    req.log.error({ err: error }, 'unhandled error');
    return reply.status(500).send({ error: 'internal_error', message: 'unexpected error' });
  });

  registerHealthRoute(app, deps);
  registerEvaluateRoute(app, { ...deps, track });
  registerDecisionRoutes(app, deps);
  registerPolicyRoutes(app, deps);
  registerEscalationRoutes(app, deps);
  registerAgentRoutes(app, deps);
  registerKeyRoutes(app, deps);

  return {
    app,
    async drain() {
      await Promise.allSettled([...background]);
    },
  };
}
