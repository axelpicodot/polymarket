/**
 * Loading policies authored as YAML files on disk into the database.
 *
 * This is how policies are managed before there is any UI: drop a file next to
 * the server, restart, done. The database is still the source of truth at
 * evaluation time, and the file only ever adds a new version — an edited file
 * never rewrites the version a past decision refers to.
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { parsePolicy, type Address, type Policy } from '@agent-guard/core';
import type { Database } from './db/client.js';
import { ensureAccount, ensureAgent } from './services/agents.js';
import { getActivePolicy, publishPolicy } from './services/policies.js';

export interface BootstrapOptions {
  policyFile?: string | undefined;
  policyDir?: string | undefined;
  accountEmail: string;
}

export interface BootstrapResult {
  accountId: string;
  loaded: Array<{ agentId: string; file: string; version: number; changed: boolean }>;
}

async function collectFiles(options: BootstrapOptions): Promise<string[]> {
  const files: string[] = [];
  if (options.policyFile) files.push(path.resolve(options.policyFile));
  if (options.policyDir) {
    const dir = path.resolve(options.policyDir);
    const info = await stat(dir).catch(() => null);
    if (!info?.isDirectory()) throw new Error(`POLICY_DIR is not a directory: ${dir}`);
    const entries = await readdir(dir);
    for (const entry of entries.sort()) {
      if (entry.endsWith('.yaml') || entry.endsWith('.yml')) files.push(path.join(dir, entry));
    }
  }
  return files;
}

/** Stable serialisation: key order must not decide whether a policy changed. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * Deep value comparison over two validated policy documents.
 *
 * The stored document comes back from JSONB, which does not preserve key
 * order. Comparing raw JSON text would publish a fresh version on every boot
 * and bury the real changes in noise.
 */
export function sameDocument(a: Policy, b: Policy): boolean {
  return canonical(a) === canonical(b);
}

export async function bootstrapPolicies(db: Database, options: BootstrapOptions): Promise<BootstrapResult> {
  const accountId = await ensureAccount(db, options.accountEmail);
  const files = await collectFiles(options);
  const loaded: BootstrapResult['loaded'] = [];

  for (const file of files) {
    const source = await readFile(file, 'utf8');
    // A malformed policy stops the boot. Starting with a policy we only half
    // understood is how an agent ends up unguarded without anyone noticing.
    const policy = parsePolicy(source);

    if (!policy.wallet_address) {
      throw new Error(`policy ${file} must declare wallet_address to be loaded from disk`);
    }

    const agent = await ensureAgent(
      db,
      accountId,
      policy.agent_id,
      policy.wallet_address as Address,
      policy.chain_id,
    );
    if (agent.walletAddress.toLowerCase() !== policy.wallet_address.toLowerCase()) {
      throw new Error(
        `policy ${file} binds agent "${policy.agent_id}" to ${policy.wallet_address}, but it is already bound to ${agent.walletAddress}`,
      );
    }

    const active = await getActivePolicy(db, agent.id);
    if (active && sameDocument(active.document, policy)) {
      loaded.push({ agentId: policy.agent_id, file, version: active.version, changed: false });
      continue;
    }

    const row = await publishPolicy(db, agent.id, policy);
    loaded.push({ agentId: policy.agent_id, file, version: row.version, changed: true });
  }

  return { accountId, loaded };
}
