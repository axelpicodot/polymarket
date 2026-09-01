-- Agent Guard — initial schema.
--
-- Two invariants are enforced by the database rather than by application code,
-- because an audit trail that depends on everyone remembering the rule is not
-- an audit trail:
--   * policies are versioned, never overwritten;
--   * decisions are append-only.

CREATE TABLE accounts (
  id UUID PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE api_keys (
  id UUID PRIMARY KEY,
  account_id UUID NOT NULL REFERENCES accounts(id),
  key_hash TEXT NOT NULL,
  key_prefix TEXT NOT NULL,
  label TEXT,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX api_keys_key_prefix_idx ON api_keys (key_prefix);

CREATE TABLE agents (
  id UUID PRIMARY KEY,
  account_id UUID NOT NULL REFERENCES accounts(id),
  agent_id TEXT NOT NULL,
  wallet_address TEXT NOT NULL,
  chain_id INTEGER NOT NULL,
  UNIQUE (account_id, agent_id)
);

CREATE TABLE policies (
  id UUID PRIMARY KEY,
  agent_id UUID NOT NULL REFERENCES agents(id),
  version INTEGER NOT NULL,
  document JSONB NOT NULL,
  active BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (agent_id, version)
);

-- At most one active version per agent.
CREATE UNIQUE INDEX policies_one_active_per_agent ON policies (agent_id) WHERE active;

CREATE TABLE decisions (
  id UUID PRIMARY KEY,
  agent_id UUID NOT NULL REFERENCES agents(id),
  policy_id UUID NOT NULL REFERENCES policies(id),
  verdict TEXT NOT NULL CHECK (verdict IN ('allow', 'block', 'escalate')),
  transaction JSONB NOT NULL,
  simulation JSONB NOT NULL,
  violations JSONB NOT NULL,
  -- Addition to the reference schema: the evaluation state (clock, rolling
  -- spend, known counterparties, threat hits) that produced this verdict.
  -- Without it a decision cannot be replayed, only re-computed against a world
  -- that has since moved on.
  spend_state JSONB NOT NULL DEFAULT '{}'::jsonb,
  declared_intent TEXT,
  trace_id TEXT,
  usd_value NUMERIC,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX decisions_agent_created_idx ON decisions (agent_id, created_at DESC);

CREATE FUNCTION decisions_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'decisions is append-only (attempted % on decision %)', TG_OP, OLD.id;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER decisions_no_update_or_delete
  BEFORE UPDATE OR DELETE ON decisions
  FOR EACH ROW EXECUTE FUNCTION decisions_append_only();

CREATE TABLE escalations (
  id UUID PRIMARY KEY,
  decision_id UUID NOT NULL REFERENCES decisions(id),
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
  resolved_by TEXT,
  resolved_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ NOT NULL,
  -- what happens when nobody answers in time, copied from the policy in force
  on_timeout TEXT NOT NULL DEFAULT 'block' CHECK (on_timeout IN ('block', 'allow')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX escalations_decision_idx ON escalations (decision_id);
CREATE INDEX escalations_pending_idx ON escalations (status, expires_at);

-- Threat intelligence, deliberately separate from customer policy: it is fed
-- from an external source, applies to every account, and is never editable
-- through the policy routes.
CREATE TABLE threat_addresses (
  address TEXT NOT NULL,
  chain_id INTEGER NOT NULL,
  category TEXT NOT NULL,
  source TEXT NOT NULL,
  notes TEXT,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (address, chain_id, source)
);

CREATE INDEX threat_addresses_lookup_idx ON threat_addresses (chain_id, address);

-- Rolling-window aggregation and counterparty lookups only ever look at
-- allowed decisions.
CREATE INDEX decisions_allowed_idx ON decisions (agent_id, created_at DESC) WHERE verdict = 'allow';
