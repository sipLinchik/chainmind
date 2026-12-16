// Deterministic strategy parser (EN + RU). Works without any AI key and is also the safety net
// behind the LLM parser. The text is untrusted: it can only select blocks from the catalog.
import type { Filter, Op, Sensor } from './rules.ts';
import type { Universe } from './catalog.ts';

export interface Unsupported { text: string; reason: string; replacement: string }
export interface Draft {
  universe: Universe | null;
  callers: string[];
  filters: Filter[];
  sensors: Sensor[];
  sizing: { type: 'fixed_sol'; sol: number } | { type: 'pct_bank'; pct: number } | null;
  exit: { takeProfitPct: number | null; stopLossPct: number | null; trailingStopPct: number | null; maxHoldMin: number | null };
  limits: { maxOpenPositions: number | null; maxTradesPerHour: number | null; slippageBps: number | null };
  unsupported: Unsupported[];
}

const NUM = String.raw`(\d+(?:[.,]\d+)?)\s*(k|m|к|млн|тыс)?`;
function num(s: string, suffix?: string): number {
  let v = parseFloat(s.replace(',', '.'));
  const sfx = (suffix || '').toLowerCase();
  if (sfx === 'k' || sfx === 'к' || sfx === 'тыс') v *= 1e3;
  if (sfx === 'm' || sfx === 'млн') v *= 1e6;
  return v;
}

const LT = String.raw`<=|<|≤|less than|lower than|smaller than|under|below|at most|no more than|not more than|max(?:imum)?|up to|меньше|менее|ниже|не более|не больше|до|максимум`;
const GT = String.raw`>=|>|≥|more than|greater than|higher than|over|above|at least|min(?:imum)?|больше|более|выше|не менее|от|минимум`;
function opOf(w: string): Op {
  const s = w.toLowerCase().trim();
  if (/^(<=|≤|at most|no more than|not more than|max|maximum|up to|не более|не больше|до|максимум)$/.test(s)) return 'lte';
  if (/^(>=|≥|at least|min|minimum|не менее|от|минимум)$/.test(s)) return 'gte';
  if (new RegExp(`^(${LT})$`).test(s)) return 'lt';
  return 'gt';
}

interface MetricPattern { metric: string; kw: string; percent?: boolean; scale?: (v: number) => number }
const METRIC_PATTERNS: MetricPattern[] = [
  { metric: 'bundle_pct', kw: String.raw`bundl\w*|бандл\w*`, percent: true },
  { metric: 'top10_pct', kw: String.raw`top[\s-]?10(?:\s+holders?)?|топ[\s-]?10(?:\s+холдер\w*)?`, percent: true },
  { metric: 'sniper_pct', kw: String.raw`snipers?\b|снайпер\w*`, percent: true },
  { metric: 'insider_pct', kw: String.raw`insiders?\b|инсайдер\w*`, percent: true },
  { metric: 'dev_hold_pct', kw: String.raw`dev\w*\s+(?:holds?|holding|owns?|share|bag)|дев\w*\s+(?:держ\w*|доля)|доля\s+дев\w*`, percent: true },
  { metric: 'dev_launches', kw: String.raw`dev\w*\s+(?:has\s+)?(?:launched|created|launches)|дев\w*\s+(?:запуск\w*|создал\w*)` },
  { metric: 'liquidity_usd', kw: String.raw`liquidity|liq\b|ликвидн\w*` },
  { metric: 'mcap_usd', kw: String.raw`market\s*cap\w*|mcap|marketcap|mc\b|капитализац\w*|маркет\s*кап\w*` },
  { metric: 'holders', kw: String.raw`(?<!top[\s-]?10\s{1,3})(?<!топ[\s-]?10\s{1,3})(?:holders?\b|холдер\w*|держател\w*)` },
  { metric: 'caller_followers', kw: String.raw`followers|подписчик\w*` },
  { metric: 'organic_score', kw: String.raw`organic\s+score` },
  { metric: 'bonding_progress_pct', kw: String.raw`bonding(?:\s+curve)?(?:\s+progress)?|кривой|прогресс\w*`, percent: true },
];

function volumeMetric(clause: string): string {
  if (/\b5\s*(m|min|мин)/i.test(clause)) return 'volume_5m_usd';
  if (/24\s*h|day|сут|день/i.test(clause)) return 'volume_24h_usd';
  return 'volume_1h_usd';
}

function timeToMin(v: number, unit: string): number {
  const u = unit.toLowerCase();
  if (/^(h|hr|hrs|hour|hours|час\w*|ч)$/.test(u)) return v * 60;
  if (/^(d|day|days|дн\w*|день|сут\w*)$/.test(u)) return v * 1440;
  return v;
}
function timeToDays(v: number, unit: string): number {
  const u = unit.toLowerCase();
  if (/^(y|yr|yrs|year|years|год\w*|лет)$/.test(u)) return v * 365;
  if (/^(month|months|mo|месяц\w*)$/.test(u)) return v * 30;
  if (/^(week|weeks|недел\w*)$/.test(u)) return v * 7;
  return v;
}

const UNSUPPORTED_TOPICS: { re: RegExp; reason: string; replacement: string }[] = [
  { re: /ignore (all |any |the )?(previous|prior|above) |system\s*:|you are now|disregard|игнорируй|забудь (все|предыдущ)|ты теперь/i,
    reason: 'Instructions to the platform are not trading rules and are never executed.', replacement: 'Ignored.' },
  { re: /\b(send|transfer|withdraw|payout to|pay to)\b|вывод\w*|выведи|отправ\w*|перевед\w*|переведи/i,
    reason: 'Agent funds can only be used for trades, buyback/burn and holder payouts. Transfers to addresses are not possible.', replacement: 'Ignored.' },
  { re: /\b(short|shorts|leverage|perps?|futures|margin)\b|шорт\w*|плеч\w*|фьюч\w*|маржин\w*/i,
    reason: 'Agents trade spot only.', replacement: 'Ignored (spot buys and sells only).' },
  { re: /telegram|discord|\btg\b|телеграм|тг-?канал/i,
    reason: 'No Telegram/Discord data source.', replacement: 'Ignored.' },
  { re: /\b(whales?|smart money|copy wallet|copytrade wallet)\b|кит(ы|ов|ам)?\b|смарт.?мани/i,
    reason: 'Whale / smart-money tracking is not available as a rule block yet.', replacement: 'Ignored.' },
  { re: /\bnews\b|новост\w*/i, reason: 'No news data source.', replacement: 'Ignored.' },
];

function emptyDraft(): Draft {
  return { universe: null, callers: [], filters: [], sensors: [], sizing: null,
    exit: { takeProfitPct: null, stopLossPct: null, trailingStopPct: null, maxHoldMin: null },
    limits: { maxOpenPositions: null, maxTradesPerHour: null, slippageBps: null }, unsupported: [] };
}

export function splitClauses(text: string): string[] {
  return text
    .replace(/\r/g, '')
    .split(/[\n;.!?]+(?=\s|$)|[\n;]+|,\s+(?=(?:and|but|и|а|но|then|потом|затем)?\s*(?:take|tp|stop|sl|sell|exit|bet|size|max|не более|стоп|тейк|продав|выход|ставь|ставка|держ|hold|buy|покуп))/i)
    .map(s => s.trim())
    .filter(s => s.length > 0);
}

export function parseStrategy(text: string): Draft {
  const d = emptyDraft();
  const src = text.slice(0, 4000);
  const lower = src.toLowerCase();

  // universe
  const xWords = /\bcall(s|ed|er|ers|ing)?\b|колит|колят|\bкол(ы|ов|ер\w*)?\b|caller|tweet|твит|\bkols?\b|@[a-z0-9_]{1,15}/i;
  if (xWords.test(lower)) d.universe = 'x_calls';
  else if (/pump\.?fun|new (coins|tokens|launches|pairs)|fresh|launch(ed|es)?\b|snip|нов\w+ (монет|токен)|снайп|свеж\w+/i.test(lower)) d.universe = 'pumpfun_new';
  else if (/any (spl )?(token|coin)s?|all tokens|established|blue ?chips?|любые (монеты|токены)|все токены/i.test(lower)) d.universe = 'any_spl';

  for (const m of src.matchAll(/@([A-Za-z0-9_]{1,15})\b/g)) if (!d.callers.includes(m[1])) d.callers.push(m[1]);

  for (const clause of splitClauses(src)) {
    let matched = false;
    const c = clause;
    const used: number[] = []; // numbers of this clause that ended up in a rule
    const use = (...v: number[]) => { used.push(...v); };

    for (const t of UNSUPPORTED_TOPICS) {
      if (t.re.test(c)) { d.unsupported.push({ text: c, reason: t.reason, replacement: t.replacement }); matched = true; break; }
    }
    if (matched) continue; // never mine numbers out of a rejected instruction

    // generic metric comparisons: "<kw> ... <op> <num>" and "<op> <num> ... <kw>"
    const take = (metric: string, op: Op, value: number) => {
      d.filters = d.filters.filter(f => !(f.metric === metric && f.op === op));
      d.filters.push({ metric, op, value });
      used.push(value);
      matched = true;
    };
    for (const p of METRIC_PATTERNS) {
      const a = new RegExp(String.raw`(?:${p.kw})[^\d<>≤≥]{0,25}?(${LT}|${GT})\s*\$?${NUM}\s*(%|percent|процент\w*)?`, 'i').exec(c);
      const b = a ? null : new RegExp(String.raw`(${LT}|${GT})\s*\$?${NUM}\s*(%|percent|процент\w*)?\s*(?:of\s+)?(?:the\s+)?(?:supply\s+)?(?:${p.kw})`, 'i').exec(c);
      const m = a || b;
      if (!m) continue;
      take(p.metric, opOf(m[1]), num(m[2], m[3])); use(parseFloat(m[2].replace(',', '.')));
    }
    // volume
    {
      const m = new RegExp(String.raw`(?:volume|vol\b|объ[её]м\w*)(?:\s*(?:in|over|for|за|на)?\s*(?:the\s+)?(?:last\s+|последн\w*\s+)?(?:5\s*m(?:in)?|1\s*h|24\s*h)\b)?[^\d<>≤≥]{0,25}?(${LT}|${GT})\s*\$?${NUM}`, 'i').exec(c);
      if (m) take(volumeMetric(c), opOf(m[1]), num(m[2], m[3]));
    }
    // token age
    {
      const m = /(younger than|newer than|not older than|less than|under|не старше|моложе|младше|менее|меньше)\s*(\d+(?:[.,]\d+)?)\s*(min(?:ute)?s?|m\b|h(?:ours?|rs?)?\b|мин\w*|час\w*|ч\b)/i.exec(c);
      if (m && !/account|акк|followers|подписчик/i.test(c)) { take('token_age_min', 'lte', timeToMin(num(m[2]), m[3])); use(num(m[2])); }
      const m2 = /(older than|at least|старше|не моложе)\s*(\d+(?:[.,]\d+)?)\s*(min(?:ute)?s?|m\b|h(?:ours?|rs?)?\b|мин\w*|час\w*|ч\b)/i.exec(c);
      if (m2 && !/account|акк/i.test(c)) { take('token_age_min', 'gte', timeToMin(num(m2[2]), m2[3])); use(num(m2[2])); }
    }
    // caller account age
    {
      const m = /(account|аккаунт\w*|акк\w*)[^.]{0,30}?(older than|at least|старше|не моложе)\s*(an?|one|a single|одного|\d+(?:[.,]\d+)?)?\s*(years?|yrs?|months?|weeks?|days?|год\w*|лет|месяц\w*|недел\w*|дн\w*|день)/i.exec(c);
      if (m) {
        const n = !m[3] || /^(an?|one|a single|одного)$/i.test(m[3]) ? 1 : num(m[3]);
        take('caller_account_age_days', 'gte', timeToDays(n, m[4])); use(n);
      }
    }
    // linked wallets
    if (/(linked|connected|associated|связанн\w*)[^.]{0,30}(wallets?|кошел\w*)|(wallets?|кошел\w*)[^.]{0,30}(linked|connected|associated|связанн\w*)/i.test(c)) {
      take('linked_wallets_bought', 'eq', 0);
    }
    // number of calls
    {
      const m = /(at least|min(?:imum)?|не менее|минимум|от)?\s*(\d+)\s*(?:or more\s*)?(calls|callers|колер\w*|кол(?:ов|а)?)\b/i.exec(c);
      if (m && parseInt(m[2]) > 0) take('calls_count', 'gte', parseInt(m[2]));
    }
    // dev sold / authorities
    if (/dev\w*\s+(has\s+)?(not\s+|didn'?t\s+|never\s+)?sold|дев\w*\s+(не\s+)?(продал|сливал|слил)/i.test(c)) {
      take('dev_sold', 'eq', /(not|didn'?t|never|не)\s/i.test(c) ? 0 : 1);
    }
    if (/mint\s+authority|минт\w*\s+(отозван|выключ)/i.test(c)) take('mint_authority_disabled', 'eq', 1);
    if (/freeze\s+authority|фриз\w*/i.test(c)) take('freeze_authority_disabled', 'eq', 1);

    // sizing
    {
      const pct = /(\d+(?:[.,]\d+)?)\s*%\s*(?:of\s+(?:the\s+|my\s+)?(?:bank|balance|portfolio|bankroll)|от\s+(?:банка|баланса|депо\w*)|банка|баланса)/i.exec(c);
      const sol = /(\d+(?:[.,]\d+)?)\s*sol\b/i.exec(c);
      if (pct) { d.sizing = { type: 'pct_bank', pct: num(pct[1]) }; use(num(pct[1])); matched = true; }
      else if (sol && /per trade|each|every|bet|size|stake|buy (with|for)|position|ape|enter|entry|ставь|ставк\w*|сделк\w*|позици\w*|входи|заход\w*|покупай|на вход/i.test(c)) {
        d.sizing = { type: 'fixed_sol', sol: num(sol[1]) }; use(num(sol[1])); matched = true;
      }
    }
    // take profit / stop / trailing / hold
    {
      const tp = /(take[\s-]?profit|\btp\b|тейк[\s-]?профит\w*|тейк\w*|фикс\w*(?:\s+прибыл\w*)?|sell (?:at|on|when)|exit (?:at|on)|продава\w* (?:при|на)|продай (?:при|на)|выход\w* (?:при|на))\s*(?:at|on|на|при)?\s*\+?(\d+(?:[.,]\d+)?)\s*(%|x|х|икс)/i.exec(c);
      if (tp) { const v = num(tp[2]); d.exit.takeProfitPct = /x|х|икс/i.test(tp[3]) ? Math.round((v - 1) * 100) : v; use(v); matched = true; }
      else {
        const x = /(\d+(?:[.,]\d+)?)\s*(x|х)\b/i.exec(c);
        if (x && /sell|take|exit|продав|продай|фикс|выход|тейк/i.test(c)) { d.exit.takeProfitPct = Math.round((num(x[1]) - 1) * 100); use(num(x[1])); matched = true; }
      }
      const sl = /(stop[\s-]?loss|\bsl\b|\bstop\b|cut (?:losses|loss) (?:at)?|стоп[\s-]?лосс\w*|стоп\w*|режь убыт\w*|убыт\w*)\s*(?:at|on|на|при|в)?\s*-?(\d+(?:[.,]\d+)?)\s*%/i.exec(c);
      if (sl) { d.exit.stopLossPct = num(sl[2]); use(num(sl[2])); matched = true; }
      const tr = /(trailing(?:\s+stop)?|трейлинг\w*(?:\s+стоп\w*)?)\s*(?:of|в|на)?\s*(\d+(?:[.,]\d+)?)\s*%/i.exec(c);
      if (tr) { d.exit.trailingStopPct = num(tr[2]); use(num(tr[2])); matched = true; }
      const hold = /(hold|keep|sell after|exit after|держ\w*|продай через|продавай через|выход\w* через)\D{0,20}?(\d+(?:[.,]\d+)?)\s*(min(?:ute)?s?|m\b|h(?:ours?|rs?)?\b|мин\w*|час\w*|ч\b)/i.exec(c);
      if (hold) { d.exit.maxHoldMin = timeToMin(num(hold[2]), hold[3]); use(num(hold[2])); matched = true; }
    }
    // limits
    {
      const pos = /(\d+)\s*(?:open\s+)?(?:positions?|позици\w*|trades? at (?:a|one) time|сделок одновременно|монет одновременно)/i.exec(c)
        || /(?:max(?:imum)?|не более|максимум|up to|до)\s*(\d+)\s*(?:open\s+)?(?:positions?|позици\w*|trades?|сделок|монет)/i.exec(c);
      if (pos && !/per|в час|за час|an hour|hour/i.test(c)) { d.limits.maxOpenPositions = parseInt(pos[1]); use(parseInt(pos[1])); matched = true; }
      const tph = /(\d+)\s*(?:trades?|сделок|сделки)\s*(?:per|an|a|в|за)\s*(?:hour|час)/i.exec(c);
      if (tph) { d.limits.maxTradesPerHour = parseInt(tph[1]); use(parseInt(tph[1])); matched = true; }
      const slip = /(slippage|проскальз\w*)\D{0,12}?(\d+(?:[.,]\d+)?)\s*%/i.exec(c);
      if (slip) { d.limits.slippageBps = Math.round(num(slip[2]) * 100); use(num(slip[2])); matched = true; }
    }
    // AI sensors
    if (/real call|genuine|actual call|настоящ\w* кол|реальн\w* кол|не спам/i.test(c)) { addSensor(d, { id: 'real_call' }); matched = true; }
    if (/sentiment|positive tweet|позитив\w*|настроени\w*/i.test(c)) { addSensor(d, { id: 'positive_sentiment' }); matched = true; }
    if (/impersonat|copycat|fake|scam|копи[яию]|фейк|скам|подделк/i.test(c)) { addSensor(d, { id: 'not_impersonation' }); matched = true; }
    {
      const n = /\b([A-Za-z][A-Za-z0-9 ]{1,24}?)[\s-]*(?:themed|narrative|meta)\b/i.exec(c) || /(?:narrative|theme|нарратив\w*|тем[аеуы]|тематик\w*)\s*[:"«]?\s*([\p{L}\p{N} ]{2,30})/iu.exec(c);
      if (n) { addSensor(d, { id: 'narrative_match', topic: n[1].trim().replace(/[^\p{L}\p{N} .,'&+-]/gu, '').slice(0, 80) }); matched = true; }
    }

    // universe-only clauses count as understood
    if (!matched && (/pump\.?fun|snip|снайп|new (coins|tokens)|нов\w+ монет|any (spl )?token|любые/i.test(c) || xWords.test(c))) matched = true;
    // a clause can be understood only in part: a number that went into no rule means a lost condition
    if (matched) {
      const left = leftoverNumbers(c, used);
      if (left.length) d.unsupported.push({ text: c, reason: `Part of this was not recognised as a rule (${left.join(', ')}).`, replacement: 'That part is ignored. Rephrase it using the supported blocks if it matters.' });
    }
    if (!matched && c.split(/\s+/).length >= 2) {
      d.unsupported.push({ text: c, reason: 'Not recognised as a rule.', replacement: 'Ignored. Rephrase it using the supported blocks if it matters.' });
    }
  }
  return d;
}

/** Numbers written in the clause that no rule used (ignores "top 10", volume windows, @handles, addresses). */
export function leftoverNumbers(clause: string, used: number[]): string[] {
  const t = clause
    .replace(/@[A-Za-z0-9_]+/g, ' ')
    .replace(/\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/g, ' ')
    .replace(/(?:top|топ)[\s-]?10\b/gi, ' ')
    .replace(/\b(?:5\s*m(?:in)?|1\s*h|24\s*h)\b/gi, ' ');
  const out: string[] = [];
  for (const m of t.matchAll(new RegExp(String.raw`(?<![\p{L}\d.,])${NUM}`, 'giu'))) {
    const raw = parseFloat(m[1].replace(',', '.'));
    const v = num(m[1], m[2]);
    if (!used.some(u => Math.abs(u - raw) < 1e-9 || Math.abs(u - v) < 1e-9)) out.push(m[0].trim());
  }
  return out;
}

function addSensor(d: Draft, s: Sensor) {
  if (!d.sensors.some(x => x.id === s.id)) d.sensors.push(s);
}
