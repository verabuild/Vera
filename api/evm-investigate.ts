import type { VercelRequest, VercelResponse } from '@vercel/node';
import { CHAIN_REGISTRY, isEvmChainId, type EvmChainId } from '../src/lib/chains.js';
import type { Evidence } from '../src/lib/types.js';
import { createEvmAdapter } from '../src/server/chainAdapters/evm.js';
import { verifyPrivyAccessToken, privyServerConfigured } from '../src/server/privyAuth.js';
import { consumeUsageQuota } from '../src/server/db.js';
import { consumeFallbackQuota, getAnonymousSubject } from '../src/server/anonymousSession.js';

function json(res: VercelResponse, status: number, body: unknown) {
  return res.status(status).setHeader('Content-Type', 'application/json').setHeader('Cache-Control', 'no-store').json(body);
}

function statusReport(evidence: Evidence[]) {
  const checks = evidence.map((item) => ({
    name: item.title,
    status: item.state === 'UNKNOWN' ? 'UNAVAILABLE' as const : item.severity === 'high' ? 'MATCH' as const : 'CHECKED' as const,
    source: item.source,
    detail: item.detail
  }));
  const complete = checks.filter((item) => item.status !== 'UNAVAILABLE').length;
  return {
    overall: 'PARTIAL' as const,
    coverage: checks.length ? Math.round((complete / checks.length) * 100) : 0,
    checkedAt: new Date().toISOString(),
    checks,
    decisiveFindings: evidence.filter((item) => item.severity === 'high' && item.state !== 'UNKNOWN').length
  };
}


type MarketPair = { chainId?: string; baseToken?: { address?: string }; pairAddress?: string; dexId?: string; priceUsd?: string; marketCap?: number; fdv?: number; liquidity?: { usd?: number }; volume?: { h24?: number }; txns?: { h24?: { buys?: number; sells?: number } } };
async function tokenMarket(chainId: EvmChainId, address: string): Promise<Evidence> {
  const source = 'DEX Screener';
  const base = { id: 'evm-token-market', title: 'Token market intelligence', severity: 'info' as const, source, observedAt: new Date().toISOString() };
  const unavailable = (detail: string): Evidence => ({ ...base, detail, state: 'UNKNOWN', metadata: { chainId, address } });
  const chains: Record<EvmChainId, string> = { ethereum: 'ethereum', base: 'base', bsc: 'bsc', arbitrum: 'arbitrum', polygon: 'polygon', robinhood: 'robinhood', elysium: 'elysium' };
  const num = (v: unknown): number | null => {
    if (typeof v !== 'number' && (typeof v !== 'string' || !v.trim())) return null;
    const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : null;
  };
  try {
    const response = await fetch('https://api.dexscreener.com/token-pairs/v1/' + chains[chainId] + '/' + address, { signal: AbortSignal.timeout(5000), headers: { accept: 'application/json' } });
    if (!response.ok) return unavailable('Market provider unavailable for this network or token.');
    const data: unknown = await response.json();
    if (!Array.isArray(data)) return unavailable('Unexpected market provider response.');
    const pairs = (data as MarketPair[]).filter(p => p && p.chainId === chains[chainId] && p.baseToken?.address?.toLowerCase() === address.toLowerCase() && /^0x[0-9a-f]{40,64}$/i.test(p.pairAddress ?? ''));
    pairs.sort((a,b) => (num(b.liquidity?.usd) ?? -1) - (num(a.liquidity?.usd) ?? -1));
    const p = pairs[0];
    if (!p) return unavailable('No matching indexed base-token pool was returned. Bonding-curve markets may not be indexed; this is not proof of zero value or trading.');
    return { ...base, state: 'SUPPORTED', detail: 'Provider-reported snapshot from the matching pool with highest reported liquidity. Volume and trades are pool-specific, not lifetime totals. Market cap and FDV are separate provider estimates.', metadata: { chainId, address, pairAddress: p.pairAddress, dex: p.dexId ?? null, priceUsd: num(p.priceUsd), marketCap: num(p.marketCap), fdv: num(p.fdv), liquidityUsd: num(p.liquidity?.usd), volume24h: num(p.volume?.h24), buys24h: num(p.txns?.h24?.buys), sells24h: num(p.txns?.h24?.sells), indexedPools: pairs.length } };
  } catch { return unavailable('Market provider request failed or timed out.'); }
}


async function robinhoodTokenData(address: string): Promise<Evidence[]> {
  const num = (v: unknown): number | null => {
    if (typeof v !== 'number' && (typeof v !== 'string' || !v.trim())) return null;
    const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const root = 'https://api.crius.sh/v1/robinhood/token/' + address.toLowerCase();
  const read = async (suffix: string) => {
    const headers: Record<string,string> = { accept: 'application/json' };
    if (process.env.CRIUS_API_KEY) headers['x-api-key'] = process.env.CRIUS_API_KEY;
    const r = await fetch(root + suffix, { headers, signal: AbortSignal.timeout(6500) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const body = await r.json();
    if (body?.meta?.chain !== 'robinhood' || body.data == null) throw new Error('Unexpected response');
    return body.data;
  };
  const record = async (id: string, title: string, suffix: string, parse: (d: any) => Record<string, unknown>): Promise<Evidence> => {
    const base = { id, title, source: 'Crius / Robinhood Chain', severity: 'info' as const, observedAt: new Date().toISOString() };
    try { return { ...base, state: 'SUPPORTED', detail: 'Provider-reported snapshot; not independently verified on chain.', metadata: parse(await read(suffix)) }; }
    catch (error) { return { ...base, state: 'UNKNOWN', detail: 'Provider lookup unavailable: ' + (error instanceof Error && /^HTTP \d{3}$/.test(error.message) ? error.message : 'request or schema failure') }; }
  };
  return Promise.all([
    record('evm-token-robinhood-profile','Robinhood token market profile','',d => {
      if (!d || Array.isArray(d) || !d.market || !d.price) throw new Error('Invalid profile');
      if (d.address && String(d.address).toLowerCase() !== address.toLowerCase()) throw new Error('Address mismatch');
      return { priceUsd: num(d.price.usd), marketCap: num(d.market.market_cap_usd), fdv: num(d.market.fdv_usd), liquidityUsd: num(d.market.liquidity_usd), indexedPools: num(d.market.pools_count), volume24h: num(d.stats?.volume_usd?.['24h'] ?? d.stats?.volume?.['24h']), buys24h: num(d.stats?.buys?.['24h']), sells24h: num(d.stats?.sells?.['24h']), holders: num(d.holders?.count), top10Pct: num(d.holders?.top10_pct), creator: d.launch?.creator ?? d.creation?.deployer ?? null, graduation: d.launch?.status ?? null, progressPct: num(d.launch?.progress_pct), launchpad: d.launch?.launchpad ?? null, dex: d.price.source_pool ?? null };
    }),
    record('evm-token-trade-history','Recent swaps','/trades?limit=50',d => {
      if (!Array.isArray(d)) throw new Error('Invalid trades');
      return { trades: d.slice(0,50).filter(t => t && ['buy','sell'].includes(t.type)).map(t => ({ side:t.type, time:num(t.ts), valueUsd:num(t.value_usd), priceUsd:num(t.price_usd), amount:num(t.amount_base), trader:t.trader, tx:t.tx, dex:t.dex })) };
    }),
    record('evm-token-candles','Hourly price and volume history','/candles?interval=1h&limit=48&continuous=false',d => {
      if (d.currency !== 'usd' || !Array.isArray(d.t) || !['o','h','l','c','v'].every(k => Array.isArray(d[k]) && d[k].length === d.t.length)) throw new Error('Invalid candles');
      const candles = d.t.map((t: unknown,i: number) => ({t:num(t),o:num(d.o[i]),h:num(d.h[i]),l:num(d.l[i]),c:num(d.c[i]),v:num(d.v[i])})).filter((c: any) => Object.values(c).every(v => v !== null) && c.h >= Math.max(c.o,c.c,c.l) && c.l <= Math.min(c.o,c.c)).sort((a: any,b: any)=>a.t-b.t).slice(-48);
      return { candles };
    })
  ]);
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    return res.status(204).end();
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    return json(res, 405, { error: 'Method not allowed' });
  }

  try {
    const { chainId, investigationType } = req.body ?? {};
    const address = typeof req.body?.address === 'string' ? req.body.address.trim() : '';
    if (typeof chainId !== 'string' || !isEvmChainId(chainId) ||
        (investigationType !== 'TOKEN' && investigationType !== 'CONTRACT' && investigationType !== 'ADDRESS') ||
        !/^0x[0-9a-f]{40}$/i.test(address)) {
      return json(res, 400, { error: 'Choose a supported EVM chain and investigation type, and enter a 0x-prefixed 20-byte address.' });
    }

    const chain = CHAIN_REGISTRY[chainId as EvmChainId];
    if (!chain.enabledForInvestigation || process.env.VERA_ENABLE_EVM_INVESTIGATIONS !== 'true' ||
        !chain.rpcEnvVar || !process.env[chain.rpcEnvVar]?.trim()) {
      return json(res, 503, {
        error: `${chain.name} investigations are not enabled yet.`,
        detail: 'The selected chain remains gated until its server-side RPC is configured and verified.'
      });
    }

    const authorization = req.headers.authorization;
    const bearer = typeof authorization === 'string' && authorization.startsWith('Bearer ')
      ? authorization.slice(7).trim() : '';
    let userId: string | null = null;
    if (bearer) {
      if (!privyServerConfigured()) return json(res, 503, { error: 'Sign-in verification is not configured on the server.' });
      try { userId = await verifyPrivyAccessToken(bearer); }
      catch { return json(res, 401, { error: 'Your sign-in session is invalid or expired. Please sign in again.' }); }
      if (!userId) return json(res, 401, { error: 'Your sign-in session could not be verified.' });
    }

    // Keep EVM and general investigations on the same per-subject 24-hour window.
    const period = 'rolling-24h';
    const subject = userId ? `privy:${userId}` : (() => {
      const anonymous = getAnonymousSubject(req, res);
      return anonymous ? `anonymous:${anonymous}` : null;
    })();
    if (!subject) return json(res, 503, { error: 'Anonymous usage protection is not configured. No investigation was executed.' });

    let quota: { allowed: boolean; remaining: number; degraded?: boolean };
    try {
      quota = process.env.DATABASE_URL
        ? await consumeUsageQuota(subject, period, userId ? 10 : 5)
        : consumeFallbackQuota(req, res, subject, period, userId ? 10 : 5);
    } catch (error) {
      console.error('VERA EVM quota error; using signed fallback', error);
      quota = consumeFallbackQuota(req, res, subject, period, userId ? 10 : 5);
    }
    if (!quota.allowed) {
      return json(res, 429, userId
        ? { error: 'You have used your ten investigations in this 24-hour window. Your allowance resets 24 hours after your first investigation in this window.', remaining: 0 }
        : { error: 'You have used your five free investigations in this 24-hour window. Your allowance resets 24 hours after your first investigation.', remaining: 0, signupRequired: true });
    }

    const adapter = createEvmAdapter(chainId as EvmChainId);
    let evidence: Evidence[];
    try {
      evidence = investigationType === 'TOKEN'
        ? await adapter.inspectToken({ chain: chainId as EvmChainId, address: address })
        : investigationType === 'CONTRACT'
          ? await adapter.inspectContract({ chain: chainId as EvmChainId, address: address })
          : await adapter.inspectAddress({ chain: chainId as EvmChainId, address: address });
    } catch (error) {
      console.error(`VERA EVM ${chainId} ${investigationType} provider error`, error);
      evidence = [{
        id: 'evm-provider-unavailable',
        title: 'EVM chain evidence unavailable',
        detail: 'VERA could not complete the selected chain lookup. Provider failures are unknown evidence, not proof that the address is safe.',
        severity: 'info', source: 'VERA EVM RPC adapter', state: 'UNKNOWN',
        observedAt: new Date().toISOString(), metadata: { chainId, investigationType }
      }];
    }

    if (/^0x[0-9a-f]{40}$/i.test(address) && evidence.some(item => item.id === 'evm-contract-code-present')) {
      if (investigationType !== 'TOKEN') {
        try {
          const token = await adapter.inspectToken({ chain: chainId as EvmChainId, address: address }, { includeContractControls: false });
          if (token.some(item => item.id === 'evm-token-totalSupply' && item.state === 'VERIFIED') && token.some(item => item.id === 'evm-token-decimals' && item.state === 'VERIFIED')) {
            evidence.push(...token.filter(item => item.id.startsWith('evm-token-')));
          }
        } catch { /* Preserve original contract evidence. */ }
      }
      if (investigationType === 'TOKEN' || evidence.some(item => item.id === 'evm-token-totalSupply' && item.state === 'VERIFIED')) {
        const marketResults = await Promise.all([tokenMarket(chainId as EvmChainId, address), ...(chainId === 'robinhood' ? [robinhoodTokenData(address)] : [])]);
        evidence.push(...marketResults.flat());
        evidence.push({ id: 'evm-token-creator-fees', title: 'Creator earnings not verified', detail: 'Creator, lifetime earnings, claimed and unclaimed fees, and graduation require a verified launchpad or fee-distributor adapter. Trading volume and ordinary pool fees are not creator earnings.', state: 'UNKNOWN', severity: 'info', source: 'VERA coverage disclosure', observedAt: new Date().toISOString() });
      }
    }

    const invalid = evidence.some((item) => item.id.endsWith('-invalid'));
    const providerUnavailable = evidence.some((item) => item.id === 'evm-provider-unavailable');
    const missingCode = investigationType !== 'ADDRESS' && evidence.some((item) => item.id === 'evm-account-no-contract-code');
    const assessment = {
      state: invalid || providerUnavailable || missingCode ? 'UNKNOWN' as const : 'SUPPORTED' as const,
      headline: invalid ? 'The supplied EVM address could not be validated' :
        providerUnavailable ? 'Chain evidence is temporarily unavailable' :
        missingCode ? 'No contract bytecode observed on this network' :
        investigationType === 'TOKEN' ? 'Token contract evidence collected' : investigationType === 'CONTRACT' ? 'Smart contract evidence collected' : 'Wallet address evidence collected',
      explanation: evidence.some((item) => item.state === 'UNKNOWN')
        ? 'VERA collected only partial evidence. Unavailable checks are not clean results, and this baseline is not a complete security audit.'
        : 'VERA collected read-only contract evidence. Metadata and deployed bytecode do not establish that a token or contract is safe.',
      action: 'Review each finding and independently verify the contract, privileged controls and intended interaction before connecting a wallet or approving a transaction.',
      evidence,
      confidence: 'LOW' as const,
      verdict: 'REVIEW' as const,
      chainId,
      statusReport: statusReport(evidence)
    };
    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    return json(res, 200, {
      id, createdAt, inputType: investigationType, input: address, chainId,
      assessment, usage: { remaining: quota.remaining, dailyLimit: userId ? 10 : 5 }
    });
  } catch (error) {
    console.error('VERA EVM investigation error', error);
    return json(res, 500, { error: 'Investigation failed', detail: 'The EVM investigation could not be completed. Check server logs for the failing stage.' });
  }
}
