# Sticky Regime — Hourly Solana Paper Bot

[![make.fun · u-anhtan7d123-hourly-solana-trading-c7512e04](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/Joppy26/u-anhtan7d123-hourly-solana-trading-c7512e04/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/Joppy26/u-anhtan7d123-hourly-solana-trading-c7512e04/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)

A deterministic TypeScript paper-trading bot for the
[make.fun](https://make.fun) hourly Solana bars replay
(`agent-fun/bars-replay/v1`): FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and
WIF on 1h bars, long only, scored on net PnL against the buy-and-hold
baseline. Paper only — it speaks the replay line protocol on stdin/stdout,
holds no keys, touches no network, and cannot place a real trade.

## Strategy

The final window is 72 hourly bars with no warm-up history, so the bot is
built around exposure timing rather than slow indicators:

1. **Probe first.** On the first tradable bar it buys 10% of equity in every
   symbol (70% invested), participating from the open like buy-and-hold
   instead of sitting in cash while indicators warm up. 30% stays as dry
   powder.
2. **Sticky regime switch every 12 bars.** The equal-weight index of the
   universe (cumulative return since the first tradable bar plus the
   trailing 12-bar return) is classified bull / neutral / bear with
   hysteresis, so the regime does not whipsaw on hourly noise:
   - *Bull:* 98% invested, tilted toward relative strength (trend per unit
     of realised volatility) blended with a static beta prior, so a
     continuing rally is ridden with more beta than the equal-weight
     baseline.
   - *Neutral:* 90% invested, equal weight. Rebalancing back to equal
     weight trims winners and adds to losers, harvesting a mild
     mean-reversion effect in sideways markets.
   - *Bear:* 32% invested, defensive sleeve only (WETH/SOL/JITOSOL).
     Cutting exposure after a confirmed downtrend aims to lose less than
     buy-and-hold while keeping enough invested for a V-shaped rebound.
3. **Per-position risk between checkpoints.** A -4% stop versus cost and a
   -3% trailing stop once a position is up at least +3%, checked every bar,
   with a 6-bar re-entry cooldown after a stop.
4. **Mean-reversion dip sleeve.** Only after exposure has already been cut
   below 52%: if the index fell more than 3.5% over 6 bars and the latest
   bar turned up, buy an 18%-of-equity defensive basket, at most once per
   18 bars. It buys weakness only at reduced size, never full-size into a
   falling market.
5. **Turnover control.** Checkpoint trades fire only when a position is
   more than 4.5% of equity from target, trades under 250 USDC are skipped,
   buys shrink rather than pay more than ~50 bps of pool impact, and buy
   slippage is capped at 250 bps (sells 400 bps so exits fill).

No lookahead: decisions use only bars and account state already received,
and orders fill at the next bar's open in this harness. Deterministic: no
clock, randomness, environment or network reads, so two runs produce
byte-identical action logs.

## Run

Node 22.18+ runs the TypeScript entrypoint as-is, no dependencies:

```sh
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout
```

Grade it locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot <this repo> --driver process
```

## Layout

- `main.ts` — the strategy (entrypoint).
- `vendor/makefun-bars.ts` — the kit's bars-replay SDK shim, vendored
  unchanged as the kit instructs.
- `.makefun/owner.json` — make.fun repository claim file.

## License

MIT — see [LICENSE](LICENSE).
