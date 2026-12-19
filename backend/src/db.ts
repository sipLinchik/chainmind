// SQLite (node:sqlite, WAL). Enough for 20-30 agents; backup = copy of the file.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { canonical, sha256Hex } from './proof/canonical.ts';

export type DB = DatabaseSync;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL,              -- draft | launching | live | paused | failed
  creator_wallet TEXT NOT NULL,
  name TEXT NOT NULL, ticker TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', image_url TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL,                -- burn | holders | private
  strategy_text TEXT NOT NULL,
  compile_json TEXT NOT NULL,        -- CompileResult (rules, understood, unsupported, defaults, onchain)
  mint TEXT, agent_pda TEXT, vault TEXT, inbox TEXT, reward TEXT,
  parent_id TEXT,
  platform_fee_bps INTEGER NOT NULL DEFAULT 1000,
  profit_bps INTEGER NOT NULL DEFAULT 5000,
  launch_json TEXT NOT NULL DEFAULT '{}',   -- signatures and steps of the launch
  paper_bank INTEGER NOT NULL DEFAULT 0,    -- lamports, paper execution only
  paper_deposited INTEGER NOT NULL DEFAULT 0,
  run_state TEXT NOT NULL DEFAULT 'idle',   -- idle | running | waiting_funds | paused | error
  admin_paused INTEGER NOT NULL DEFAULT 0,
  hidden INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at INTEGER NOT NULL, launched_at INTEGER, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS agents_status ON agents(status);
CREATE UNIQUE INDEX IF NOT EXISTS agents_mint ON agents(mint) WHERE mint IS NOT NULL;

CREATE TABLE IF NOT EXISTS positions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  mint TEXT NOT NULL, symbol TEXT,
  qty TEXT NOT NULL,                  -- raw token amount (string bigint)
  cost_lamports INTEGER NOT NULL,
  entry_price_usd REAL, peak_price_usd REAL, last_price_usd REAL,
  opened_at INTEGER NOT NULL, closed_at INTEGER,
  exit_lamports INTEGER, status TEXT NOT NULL,  -- open | closed
  open_tx TEXT, close_tx TEXT, close_reason TEXT
);
CREATE INDEX IF NOT EXISTS positions_agent ON positions(agent_id, status);

CREATE TABLE IF NOT EXISTS decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  ts INTEGER NOT NULL,
  action TEXT NOT NULL,               -- buy | sell | skip | wait | error
  mint TEXT, symbol TEXT,
  reason TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}',
  tx TEXT,
  batch_id INTEGER
);
CREATE INDEX IF NOT EXISTS decisions_agent ON decisions(agent_id, id);

CREATE TABLE IF NOT EXISTS log_batches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT NOT NULL, ts INTEGER NOT NULL, first_id INTEGER NOT NULL, last_id INTEGER NOT NULL,
  count INTEGER NOT NULL, hash TEXT NOT NULL, tx TEXT
);

CREATE TABLE IF NOT EXISTS seen (
  agent_id TEXT NOT NULL, mint TEXT NOT NULL, ts INTEGER NOT NULL,
  PRIMARY KEY (agent_id, mint)
);

CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);

-- platform ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  wallet TEXT NOT NULL UNIQUE,        -- login wallet (Privy / Sign-In With Solana)
  privy_id TEXT, x_handle TEXT, x_id TEXT,
  beta_tier TEXT,                     -- tier assigned by admin in beta mode (no CA)
  created_at INTEGER NOT NULL, last_login_at INTEGER
);
CREATE TABLE IF NOT EXISTS wallets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  address TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL DEFAULT '',
  enc_secret TEXT NOT NULL,           -- AES-256-GCM (iv.tag.ciphertext, base64), never returned by the API except export
  origin TEXT NOT NULL,               -- generated | imported
  archived INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS wallets_user ON wallets(user_id);
CREATE TABLE IF NOT EXISTS wallet_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  wallet_id TEXT NOT NULL, user_id TEXT NOT NULL, ts INTEGER NOT NULL,
  kind TEXT NOT NULL,                 -- withdraw | swap | fund_agent | copy_buy | copy_sell | export | import | generate | buy_coin
  amount_lamports INTEGER, mint TEXT, token_amount TEXT, counterparty TEXT,
  tx TEXT, status TEXT NOT NULL DEFAULT 'ok', note TEXT
);
CREATE INDEX IF NOT EXISTS wallet_events_wallet ON wallet_events(wallet_id, id);
CREATE TABLE IF NOT EXISTS copies (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL, agent_id TEXT NOT NULL, wallet_id TEXT NOT NULL,
  per_trade_lamports INTEGER NOT NULL, total_limit_lamports INTEGER NOT NULL,
  spent_lamports INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,               -- active | stopped | limit_reached
  created_at INTEGER NOT NULL, stopped_at INTEGER
);
CREATE INDEX IF NOT EXISTS copies_agent ON copies(agent_id, status);
CREATE TABLE IF NOT EXISTS copy_trades (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  copy_id TEXT NOT NULL, agent_id TEXT NOT NULL, user_id TEXT NOT NULL, wallet_id TEXT NOT NULL,
  ts INTEGER NOT NULL, side TEXT NOT NULL, mint TEXT NOT NULL, symbol TEXT,
  lamports INTEGER NOT NULL,          -- SOL in (buy) / out (sell)
  qty TEXT NOT NULL DEFAULT '0',
  fee_lamports INTEGER NOT NULL DEFAULT 0, fee_bps INTEGER NOT NULL DEFAULT 0,
  mode TEXT NOT NULL,                 -- paper | live
  tx TEXT, status TEXT NOT NULL, error TEXT
);
CREATE INDEX IF NOT EXISTS copy_trades_copy ON copy_trades(copy_id, mint);
CREATE TABLE IF NOT EXISTS platform_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL,                 -- fee_income | copy_fee | private_fee | platform_burn | prize_payout | rollover
  bucket TEXT NOT NULL,               -- platform_burn | prize
  lamports INTEGER NOT NULL,          -- + income into the bucket, - spent from the bucket
  agent_id TEXT, tx TEXT, note TEXT
);
CREATE TABLE IF NOT EXISTS prizes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  day TEXT NOT NULL UNIQUE,           -- period key (UTC), e.g. 2026-12-16
  agent_id TEXT, agent_name TEXT, mint TEXT, pnl_pct REAL,
  pool_lamports INTEGER NOT NULL, spent_lamports INTEGER NOT NULL DEFAULT 0,
  tokens_bought TEXT, buy_tx TEXT, burn_tx TEXT,
  status TEXT NOT NULL,               -- paid | rollover | failed | pending
  note TEXT, ts INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_snapshots (
  agent_id TEXT NOT NULL, ts INTEGER NOT NULL,
  equity INTEGER NOT NULL, bank INTEGER NOT NULL, deposits_total INTEGER NOT NULL,
  PRIMARY KEY (agent_id, ts)
);
CREATE TABLE IF NOT EXISTS economy_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT NOT NULL, ts INTEGER NOT NULL,
  kind TEXT NOT NULL,                 -- fees_distributed | profit_settled | holders_payout | buyback | burn | paper_profit
  lamports INTEGER NOT NULL DEFAULT 0, tokens TEXT, tx TEXT, note TEXT
);
CREATE INDEX IF NOT EXISTS economy_agent ON economy_events(agent_id, id);
CREATE TABLE IF NOT EXISTS admin_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, details_json TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, level TEXT NOT NULL, key TEXT NOT NULL, message TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS api_usage (
  day TEXT NOT NULL, provider TEXT NOT NULL, calls INTEGER NOT NULL DEFAULT 0, errors INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (day, provider)
);
`;

const MIGRATIONS = [
  'ALTER TABLE agents ADD COLUMN paper_hwm INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE agents ADD COLUMN paper_profit_shared INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE agents ADD COLUMN owner_user_id TEXT',
  'ALTER TABLE agents ADD COLUMN reward_bps INTEGER NOT NULL DEFAULT 4000',
  'ALTER TABLE agents ADD COLUMN last_payout_at INTEGER',
  'ALTER TABLE agents ADD COLUMN last_settle_at INTEGER',
  'ALTER TABLE positions ADD COLUMN last_value_lamports INTEGER',
  'ALTER TABLE positions ADD COLUMN peak_value_lamports INTEGER',
  'ALTER TABLE positions ADD COLUMN no_route_ticks INTEGER NOT NULL DEFAULT 0',
  // hidden updates: fork & royalties, private agents, launch from X
  'ALTER TABLE agents ADD COLUMN royalty_bps INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE agents ADD COLUMN royalty_wallet TEXT',
  'ALTER TABLE agents ADD COLUMN wallet_id TEXT',
  'ALTER TABLE agents ADD COLUMN stopped_at INTEGER',
  'ALTER TABLE agents ADD COLUMN source TEXT NOT NULL DEFAULT \'web\'',
  'ALTER TABLE agents ADD COLUMN x_author_id TEXT',
  'ALTER TABLE agents ADD COLUMN x_author_handle TEXT',
  'ALTER TABLE agents ADD COLUMN x_tweet_id TEXT',
  `CREATE TABLE IF NOT EXISTS x_mentions (
    tweet_id TEXT PRIMARY KEY, author_id TEXT NOT NULL, author_handle TEXT NOT NULL, text TEXT NOT NULL,
    created_at INTEGER NOT NULL, received_at INTEGER NOT NULL,
    origin TEXT NOT NULL,            -- official | stub
    status TEXT NOT NULL,            -- new | draft | ignored | failed
    agent_id TEXT, note TEXT,
    reply_text TEXT, reply_id TEXT, reply_mode TEXT, reply_cost_usd REAL, reply_error TEXT
  )`,
  'CREATE INDEX IF NOT EXISTS x_mentions_status ON x_mentions(status, received_at)',
  // Helius credit budget (per UTC day and method) and facts that never change (cached forever)
  `CREATE TABLE IF NOT EXISTS helius_usage (
    day TEXT NOT NULL, method TEXT NOT NULL, calls INTEGER NOT NULL DEFAULT 0, errors INTEGER NOT NULL DEFAULT 0, credits INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, method)
  )`,
  'CREATE TABLE IF NOT EXISTS funded_by (wallet TEXT PRIMARY KEY, funder TEXT, type TEXT, source TEXT NOT NULL, at INTEGER NOT NULL)',
  // launch facts of a coin: computed once (with_insiders 0/1); facts_json NULL = launch not reachable (too much history)
  'CREATE TABLE IF NOT EXISTS launch_facts (mint TEXT NOT NULL, with_insiders INTEGER NOT NULL, facts_json TEXT, at INTEGER NOT NULL, PRIMARY KEY (mint, with_insiders))',
  // hidden update "$CHAINMIND trader": the platform's own agent (agent id = the $CHAINMIND mint, no coin launch, fees sent by the team)
  'ALTER TABLE agents ADD COLUMN official INTEGER NOT NULL DEFAULT 0',
  // hidden update "Proof of Mind": every decision keeps its canonical JSON and leaf hash; pom_commits is the
  // ordered list of everything written into the agent account hash chain (LogDecisions)
  'ALTER TABLE decisions ADD COLUMN pom_json TEXT',
  'ALTER TABLE decisions ADD COLUMN pom_leaf TEXT',
  'ALTER TABLE decisions ADD COLUMN pom_commit INTEGER',
  `CREATE TABLE IF NOT EXISTS pom_commits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL,
    kind TEXT NOT NULL,              -- mind | batch | legacy
    entry TEXT NOT NULL,             -- 32-byte hex written into the chain (mind hash / Merkle root / legacy batch hash)
    count INTEGER NOT NULL DEFAULT 0,
    first_id INTEGER, last_id INTEGER,
    mind_json TEXT, retro INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,            -- queued | pending | confirmed | failed
    seq INTEGER,                     -- position in the agent account hash chain (confirmed only)
    tx TEXT, fee_lamports INTEGER, ts INTEGER NOT NULL, confirmed_at INTEGER, error TEXT
  )`,
  'CREATE INDEX IF NOT EXISTS pom_commits_agent ON pom_commits(agent_id, id)',
  'CREATE INDEX IF NOT EXISTS decisions_pom ON decisions(agent_id, pom_commit)',
  // hidden update "Hive Memory": marked wallets (rug creators), written onchain as a memo hash chain; coins already checked
  `CREATE TABLE IF NOT EXISTS hive_marks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    wallet TEXT NOT NULL, kind TEXT NOT NULL, mint TEXT, symbol TEXT, rule TEXT NOT NULL,
    reason TEXT NOT NULL, facts_json TEXT NOT NULL, proof_tx TEXT, source TEXT NOT NULL,
    seq INTEGER, prev TEXT, doc TEXT, entry TEXT,
    status TEXT NOT NULL,
    memo_tx TEXT, ts INTEGER NOT NULL, confirmed_at INTEGER, error TEXT,
    UNIQUE (wallet, kind, mint)
  )`,
  'CREATE INDEX IF NOT EXISTS hive_marks_wallet ON hive_marks(wallet)',
  'CREATE TABLE IF NOT EXISTS hive_checked (mint TEXT PRIMARY KEY, at INTEGER NOT NULL, verdict TEXT NOT NULL, note TEXT)',
  // hidden update "Self-learning traders": versions of the rules (1 = creator's), each written onchain as a memo chained by prev
  `CREATE TABLE IF NOT EXISTS learn_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT NOT NULL, version INTEGER NOT NULL,
    rules_json TEXT NOT NULL, rules_hash TEXT NOT NULL, changes_json TEXT NOT NULL, why TEXT NOT NULL, explain TEXT, stats_json TEXT NOT NULL,
    prev TEXT, doc TEXT, entry TEXT, status TEXT NOT NULL, memo_tx TEXT, ts INTEGER NOT NULL, confirmed_at INTEGER, error TEXT,
    UNIQUE (agent_id, version)
  )`,
  'CREATE INDEX IF NOT EXISTS learn_versions_agent ON learn_versions(agent_id, version)',
  'CREATE TABLE IF NOT EXISTS learn_reviews (id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT NOT NULL, ts INTEGER NOT NULL, trades INTEGER NOT NULL, note TEXT NOT NULL, stats_json TEXT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS learn_reviews_agent ON learn_reviews(agent_id, id)',
  'ALTER TABLE agents ADD COLUMN learning INTEGER NOT NULL DEFAULT 0',
];

export function openDb(path: string): DB {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  for (const m of MIGRATIONS) { try { db.exec(m); } catch { /* column exists */ } }
  // agents created before the HWM column: their deposits are the starting high-water mark
  db.exec('UPDATE agents SET paper_hwm = paper_deposited WHERE paper_hwm = 0 AND paper_deposited > 0 AND paper_profit_shared = 0');
  return db;
}

export interface AgentRow {
  id: string; status: string; creator_wallet: string; name: string; ticker: string; description: string; image_url: string;
  mode: 'burn' | 'holders' | 'private'; strategy_text: string; compile_json: string; mint: string | null; agent_pda: string | null;
  vault: string | null; inbox: string | null; reward: string | null; parent_id: string | null; platform_fee_bps: number; profit_bps: number;
  launch_json: string; paper_bank: number; paper_deposited: number; run_state: string; admin_paused: number; hidden: number;
  error: string | null; created_at: number; launched_at: number | null; updated_at: number;
  paper_hwm: number; paper_profit_shared: number; owner_user_id: string | null; reward_bps: number;
  last_payout_at: number | null; last_settle_at: number | null;
  royalty_bps: number; royalty_wallet: string | null; wallet_id: string | null; stopped_at: number | null;
  source: string; x_author_id: string | null; x_author_handle: string | null; x_tweet_id: string | null;
  /** 1 = the official $CHAINMIND trader */
  official: number;
  /** self-learning trader (hidden update): rules carry the learn block */
  learning: number;
}

export function getAgent(db: DB, id: string): AgentRow | undefined {
  return db.prepare('SELECT * FROM agents WHERE id = ? OR agent_pda = ? OR mint = ?').get(id, id, id) as AgentRow | undefined;
}

/** Proof of Mind: current brain fingerprint per agent id (set by proof/mind.ts), referenced by every decision. */
export const pomMinds = new Map<string, string>();
/** What the agent saw and how it decided (market snapshot, model answers, rule verdict). */
export interface DecisionProofInput { input?: unknown; model?: unknown; rules?: unknown }

export function logDecision(db: DB, agentId: string, action: string, reason: string, extra: { mint?: string; symbol?: string; details?: unknown; tx?: string; pom?: DecisionProofInput } = {}) {
  const ts = Date.now();
  const r = reason.slice(0, 500);
  const details = extra.details ?? {};
  const res = db.prepare('INSERT INTO decisions (agent_id, ts, action, mint, symbol, reason, details_json, tx) VALUES (?,?,?,?,?,?,?,?)')
    .run(agentId, ts, action, extra.mint ?? null, extra.symbol ?? null, r, JSON.stringify(details), extra.tx ?? null);
  // the decision document is fixed at the moment of the decision; its sha256 is the Merkle leaf
  try {
    const id = Number(res.lastInsertRowid);
    const doc = canonical({
      v: 'cm-decision/1', agent: agentId, id, ts, action, mint: extra.mint ?? null, symbol: extra.symbol ?? null, reason: r, tx: extra.tx ?? null,
      details, input: extra.pom?.input ?? null, model: extra.pom?.model ?? null, rules: extra.pom?.rules ?? null, mind: pomMinds.get(agentId) ?? null,
    });
    db.prepare('UPDATE decisions SET pom_json = ?, pom_leaf = ? WHERE id = ?').run(doc, sha256Hex(doc), id);
  } catch { /* the decision itself is logged; a missing leaf only means no proof for it */ }
}

export function kvGet(db: DB, k: string): string | null {
  const r = db.prepare('SELECT v FROM kv WHERE k = ?').get(k) as { v: string } | undefined;
  return r?.v ?? null;
}
export function kvSet(db: DB, k: string, v: string) {
  db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, v);
}
