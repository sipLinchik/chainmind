// Live check of the X scenarios over twitterapi.io: shared batched feed, calls with mints, caller
// account age / followers, linked wallets (bio + tweets + funding hop), request count and cost.
// usage: node scripts/x-check.ts handle1,handle2,...
import { XData } from '../src/data/twitter.ts';
import { classifyAddrs, fundedByInfo } from '../src/data/helius.ts';

const handles = (process.argv[2] ?? 'blknoiz06,MustStopMurad,aeyakovenko,pumpdotfun,a1lon9,Cented7,cupseyy').split(',');
const x = new XData({ classify: a => classifyAddrs(a), fundedBy: w => fundedByInfo(w), pollSeconds: () => 60 });
const since = Date.now() - 6 * 3_600_000;
// pretend the feed has been running: first poll looks back 6 h instead of 10 min
x.lastPollAt = since + 60_000;
for (const h of handles) x.wanted.set(h.toLowerCase(), Date.now());
const t0 = Date.now();
await x.poll(true);
console.log(`poll of ${handles.length} handles: ${x.stats.requests} requests, ${x.tweets.size} tweets, ${Date.now() - t0} ms`);
for (const h of handles) {
  const tw = await x.recentTweets(h, since);
  const calls = 'noData' in tw ? [] : tw;
  const acc = await x.account(h);
  const a = 'noData' in acc ? null : acc;
  console.log(`@${h}: age ${a?.createdAt ? Math.round((Date.now() - a.createdAt) / 86_400_000) + ' d' : '-'}, followers ${a?.followers ?? '-'}, calls with a CA (6h) ${calls.length}${calls.length ? ` e.g. ${calls[0].mints[0]}` : ''}, linked wallets ${a?.wallets.length ?? 0}${a?.wallets.length ? ` (${a.wallets.slice(0, 2).join(', ')})` : ''}`);
  for (const c of calls.slice(0, 3)) for (const m of c.mints) console.log(`   call ${m}: calls by tracked = ${x.callsCount(m, handles)}`);
}
const before = x.stats.requests;
for (let i = 0; i < 30; i++) await x.recentTweets(handles[i % handles.length], since); // 30 agent ticks
for (const h of handles) await x.account(h);
console.log(`30 agent reads + ${handles.length} profile reads after warmup: ${x.stats.requests - before} new requests`);
console.log('stats', JSON.stringify(x.view()));
process.exit(0);
