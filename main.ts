// Hourly Solana paper-trading bot for the agent-fun/bars-replay/v1 harness.
//
// Idea, in one line: start invested like the buy-and-hold baseline, then let a
// slow regime switch (checked every 12 hourly bars) decide how much market
// exposure to keep, while hard per-position stops cut losers between checks.
//
// Why this shape for a 72-bar final window with no warm-up history:
//   * There is no history before bar 0, so a classic indicator bot sits in
//     cash for its first day and can never catch a rally that starts at the
//     open. This bot instead buys a 10%-of-equity probe in every symbol on
//     the first tradable bar (70% invested), so it participates from the
//     start like buy-and-hold, with 30% cash held back as dry powder.
//   * Every 12 bars it classifies the regime from the equal-weight index of
//     the universe (cumulative log return since the first tradable bar and
//     the trailing 12-bar return), with hysteresis so the regime is sticky:
//       bull    -> 98% invested, tilted toward relative strength blended
//                  with a static beta prior (memecoins high, WETH low), so a
//                  continuing rally is ridden with more beta than the
//                  equal-weight baseline holds.
//       neutral -> 90% invested, equal weight. Rebalancing back to equal
//                  weight trims winners and adds to losers, a mild
//                  mean-reversion harvest in sideways markets.
//       bear    -> 32% invested, only in the defensive sleeve
//                  (WETH/SOL/JITOSOL). Cutting exposure after a confirmed
//                  downtrend is how this bot tries to lose less than
//                  buy-and-hold in a falling window, while keeping enough
//                  invested to not be left behind by a V-shaped rebound.
//   * Between checkpoints, risk is handled per position: a -4% stop versus
//     cost, and a -3% trailing stop once a position is up at least +3%.
//     A stopped symbol cools down for 6 bars before it can be re-bought.
//   * Mean-reversion dip sleeve: if exposure has already been cut below
//     52%, the index fell more than 3.5% over 6 bars, and the latest bar
//     turned up, buy an 18%-of-equity defensive basket (at most once per
//     18 bars). It only ever buys weakness after exposure was cut, never
//     catches a falling knife at full size.
//   * Turnover control: checkpoint trades only fire when a position is more
//     than 4.5% of equity away from its target, and trades under 250 USDC
//     are skipped, because round-trip costs (fee + slippage + pool impact)
//     are roughly 0.3-0.5% of notional in this harness.
//
// Determinism: no clock, no randomness, no environment, no network. Every
// decision is a pure function of the bars and account state received so
// far; ties break by universe order. Orders decided on a bar fill at the
// next bar's open in this harness, so nothing here uses future information.
//
// Paper only: this speaks the replay line protocol on stdin/stdout. It has
// no keys, no wallet, and no way to place a real trade.

import { runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

// ---- parameters (fractions of equity unless noted) -------------------------
const PROBE_WEIGHT = 0.1; // per symbol on the first tradable bar
const CHECK_EVERY = 12; // bars between regime checkpoints
const BAND = 0.045; // ignore target drift smaller than this
const STOP_LOSS = 0.04; // exit a position down this much versus cost
const TRAIL_ARM = 0.03; // trailing stop arms once up this much
const TRAIL_STOP = 0.03; // ...and exits on this fall from the peak value
const COOLDOWN_BARS = 6; // bars before a stopped symbol can be re-bought
const BULL_EXPOSURE = 0.98;
const NEUTRAL_EXPOSURE = 0.9;
const BEAR_EXPOSURE = 0.32;
const BULL_TILT = 0.45; // strength of the relative-strength/beta tilt
const DIP_MAX_EXPOSURE = 0.52;
const DIP_DROP_6 = -0.035;
const DIP_SIZE = 0.18;
const DIP_COOLDOWN = 18;
const MIN_TRADE_USDC = 250;
const MAX_IMPACT_BPS = 50n; // shrink a buy rather than pay more impact
const BUY_SLIPPAGE_BPS = 250;
const SELL_SLIPPAGE_BPS = 400;

// Static beta priors: how much each symbol tends to move with the Solana
// market. Used only to tilt the bull book and pick the defensive sleeve;
// unknown symbols default to 1.
const BETA_PRIOR: Record<string, number> = {
  FARTCOIN: 1.5,
  POPCAT: 1.45,
  WIF: 1.35,
  RAY: 1.25,
  SOL: 0.9,
  JITOSOL: 0.9,
  WETH: 0.75,
};
const DEFENSIVE: Record<string, number> = { WETH: 0.4, SOL: 0.35, JITOSOL: 0.25 };

// ---- state ------------------------------------------------------------------
type Regime = 'bull' | 'neutral' | 'bear';
let regime: Regime = 'neutral';
let tradableSeq = -1; // counts batches we may trade on (warm-up excluded)
let refIndex = -1; // closes[] index of the first tradable bar
let lastDipSeq = -1000;
const closes = new Map<string, number[]>();
const peakValue = new Map<string, bigint>();
const cooldownUntil = new Map<string, number>();

function logReturn(symbol: string, barsAgo: number | null): number {
  const c = closes.get(symbol);
  if (c === undefined || c.length === 0) return 0;
  const from = barsAgo === null ? c[Math.max(refIndex, 0)]! : c[Math.max(c.length - 1 - barsAgo, 0)]!;
  return Math.log(c[c.length - 1]! / from);
}

function indexReturn(state: BarsState, barsAgo: number | null): number {
  let sum = 0;
  let n = 0;
  for (const { symbol } of state.hello.symbols) {
    if ((closes.get(symbol)?.length ?? 0) === 0) continue;
    sum += logReturn(symbol, barsAgo);
    n++;
  }
  return n === 0 ? 0 : sum / n;
}

/** Relative strength: trend per unit of realised volatility, plus beta prior. */
function strength(symbol: string): number {
  const c = closes.get(symbol) ?? [];
  const rets: number[] = [];
  for (let i = Math.max(1, c.length - 24); i < c.length; i++) rets.push(Math.log(c[i]! / c[i - 1]!));
  let vol = 0.008;
  if (rets.length >= 4) {
    const mean = rets.reduce((a, x) => a + x, 0) / rets.length;
    vol = Math.sqrt(rets.reduce((a, x) => a + (x - mean) * (x - mean), 0) / rets.length);
  }
  vol = Math.max(vol, 0.003);
  const trend = 0.5 * logReturn(symbol, null) + 0.5 * logReturn(symbol, 12);
  return trend / vol + 2 * (BETA_PRIOR[symbol] ?? 1);
}

function updateRegime(state: BarsState): void {
  const cum = indexReturn(state, null);
  const t12 = indexReturn(state, 12);
  if (cum > 0.02 && t12 > -0.01) regime = 'bull';
  else if ((cum < -0.03 && t12 < 0.005) || t12 < -0.035) regime = 'bear';
  else if (regime === 'bear' && t12 < 0.01 && cum < 0) return; // sticky bear
  else if (regime === 'bull' && cum > 0 && t12 > -0.02) return; // sticky bull
  else regime = 'neutral';
}

function targetWeights(state: BarsState): Map<string, number> {
  const symbols = state.hello.symbols.map((s) => s.symbol);
  const cap = state.hello.caps.max_weight_bps / 10_000 - 0.005;
  const tgt = new Map<string, number>();
  if (regime === 'bull') {
    const ranked = [...symbols].sort((a, b) => strength(b) - strength(a) || symbols.indexOf(a) - symbols.indexOf(b));
    const mid = (ranked.length - 1) / 2;
    ranked.forEach((symbol, i) => {
      const w = (BULL_EXPOSURE / ranked.length) * (1 + (BULL_TILT * (mid - i)) / Math.max(mid, 1));
      tgt.set(symbol, Math.min(w, cap));
    });
  } else if (regime === 'bear') {
    const present = symbols.filter((s) => DEFENSIVE[s] !== undefined);
    const sleeve = present.length > 0 ? present : [...symbols].sort((a, b) => (BETA_PRIOR[a] ?? 1) - (BETA_PRIOR[b] ?? 1)).slice(0, 3);
    const total = sleeve.reduce((a, s) => a + (DEFENSIVE[s] ?? 1 / sleeve.length), 0);
    for (const symbol of symbols) {
      tgt.set(symbol, sleeve.includes(symbol) ? (BEAR_EXPOSURE * (DEFENSIVE[symbol] ?? 1 / sleeve.length)) / total : 0);
    }
  } else {
    for (const symbol of symbols) tgt.set(symbol, Math.min(NEUTRAL_EXPOSURE / symbols.length, cap));
  }
  return tgt;
}

/**
 * A buy order shrunk to respect the per-symbol weight cap and the pool-impact
 * budget, or null when what is left is below the minimum trade size. Every
 * buy path (probe, dip sleeve, checkpoint) goes through here so no path can
 * accidentally overshoot a cap the others respect.
 */
function cappedBuy(state: BarsState, symbol: string, amount: bigint, minTrade: number): BuyInput | null {
  const room = state.weightRoom(symbol);
  if (amount > room) amount = room;
  const impact = state.impactBps(symbol, amount);
  if (impact !== null && impact > MAX_IMPACT_BPS && impact > 0n) amount = (amount * MAX_IMPACT_BPS) / impact;
  if (amount < BigInt(minTrade)) return null;
  return { side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: BUY_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const list = closes.get(bar.symbol) ?? [];
      list.push(Number(bar.c));
      closes.set(bar.symbol, list);
    }
    if (state.warmingUp) return [];
    tradableSeq++;
    if (refIndex < 0) refIndex = Math.max((closes.get(state.hello.symbols[0]!.symbol)?.length ?? 1) - 1, 0);

    const equity = Number(state.equity);
    const minTrade = Math.max(MIN_TRADE_USDC * 10 ** state.hello.capital.quote_scale, Number(state.hello.fees.min_notional_quote_units));
    const symbols = state.hello.symbols.map((s) => s.symbol);
    const priced = symbols.filter((s) => state.close(s) !== null);
    if (priced.length === 0 || equity <= 0) return [];

    // First tradable bar: the diversified probe.
    if (tradableSeq === 0) {
      const each = BigInt(Math.floor(equity * PROBE_WEIGHT));
      return priced.flatMap((symbol) => {
        const order = cappedBuy(state, symbol, each, minTrade);
        return order === null ? [] : [order];
      });
    }

    const orders: OrderInput[] = [];
    const fullySold = new Set<string>();

    // Per-position stops, checked every bar.
    for (const symbol of symbols) {
      const held = state.positions.get(symbol);
      if (held === undefined || held.qty === 0n) continue;
      const value = state.value(symbol, held.qty);
      const peak = peakValue.get(symbol);
      if (peak === undefined || value > peak) peakValue.set(symbol, value);
      const pnl = held.cost > 0n ? Number(value) / Number(held.cost) - 1 : 0;
      const fromPeak = peak !== undefined && peak > 0n ? Number(value) / Number(Math.max(Number(peak), Number(value))) - 1 : 0;
      if (pnl <= -STOP_LOSS || (pnl >= TRAIL_ARM && fromPeak <= -TRAIL_STOP)) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS } satisfies SellInput);
        fullySold.add(symbol);
        peakValue.delete(symbol);
        cooldownUntil.set(symbol, tradableSeq + COOLDOWN_BARS);
      }
    }

    const invested = symbols.reduce((a, s) => {
      const held = state.positions.get(s);
      return a + (held === undefined ? 0 : Number(state.value(s, held.qty)));
    }, 0);
    const exposure = invested / equity;

    // Mean-reversion dip sleeve, only after exposure was already cut.
    if (
      orders.length === 0 &&
      tradableSeq >= 6 &&
      tradableSeq - lastDipSeq >= DIP_COOLDOWN &&
      exposure < DIP_MAX_EXPOSURE &&
      indexReturn(state, 6) < DIP_DROP_6 &&
      indexReturn(state, 1) > 0
    ) {
      const basket = Object.keys(DEFENSIVE).filter((s) => priced.includes(s));
      const total = basket.reduce((a, s) => a + DEFENSIVE[s]!, 0);
      const budget = Math.min(Number(state.cash) * 0.9, equity * DIP_SIZE);
      if (basket.length > 0 && budget > minTrade) {
        lastDipSeq = tradableSeq;
        return basket.flatMap((symbol) => {
          const order = cappedBuy(state, symbol, BigInt(Math.floor((budget * DEFENSIVE[symbol]!) / total)), minTrade);
          return order === null ? [] : [order];
        });
      }
    }

    if (tradableSeq % CHECK_EVERY !== 0) return orders;

    // Regime checkpoint: move toward target weights, outside the band only.
    updateRegime(state);
    const tgt = targetWeights(state);
    for (const symbol of symbols) {
      const held = state.positions.get(symbol);
      if (held === undefined || held.qty === 0n || fullySold.has(symbol)) continue;
      const value = Number(state.value(symbol, held.qty));
      const want = (tgt.get(symbol) ?? 0) * equity;
      if (value > want + BAND * equity) {
        const frac = want === 0 ? 1 : Math.min(1, (value - want) / value);
        if (frac >= 0.2 && value * frac >= minTrade) {
          const qty = frac >= 0.999 ? held.qty : (held.qty * BigInt(Math.floor(frac * 10_000))) / 10_000n;
          if (qty > 0n) {
            orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS } satisfies SellInput);
            if (frac >= 0.999) {
              fullySold.add(symbol);
              peakValue.delete(symbol);
            }
          }
        }
      }
    }

    // Buys are funded only by cash on hand; sell proceeds land next bar.
    const buys: { symbol: string; amount: number }[] = [];
    for (const symbol of priced) {
      if (tradableSeq < (cooldownUntil.get(symbol) ?? -1)) continue;
      const held = state.positions.get(symbol);
      const value = held === undefined || fullySold.has(symbol) ? 0 : Number(state.value(symbol, held.qty));
      const want = (tgt.get(symbol) ?? 0) * equity;
      if (want > value + BAND * equity) buys.push({ symbol, amount: want - value });
    }
    const totalBuy = buys.reduce((a, b) => a + b.amount, 0);
    if (totalBuy > 0 && state.cash > 0n) {
      const scale = Math.min(1, (Number(state.cash) * 0.995) / totalBuy);
      for (const buy of buys) {
        const order = cappedBuy(state, buy.symbol, BigInt(Math.floor(buy.amount * scale)), minTrade);
        if (order !== null) orders.push(order);
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
