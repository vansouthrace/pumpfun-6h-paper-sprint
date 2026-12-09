# Sprint Surfer — Pump.fun 6H Paper Sprint

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/vansouthrace/pumpfun-6h-paper-sprint/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/vansouthrace/pumpfun-6h-paper-sprint/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

A deterministic paper-trading bot for the [Pump.fun 6H Paper Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e) on make.fun. It trades 10 SOL of paper money on a live 6-hour Pump.fun bonding-curve replay, ranked by net PnL.

## Strategy

Sprint Surfer rides short bursts of genuine buy pressure on young bonding curves, then gets out fast:

- **Entry:** a coin aged 240+ slots whose last 40 slots show net inflow ≥ 0.6 SOL, ≥ 4 buys from ≥ 3 distinct wallets, price up 4–200% vs the window start, price within 10% of the window high, and accelerating inflow (newer half beating the older half). No single wallet may dominate more than 80% of buy SOL.
- **Sizing:** first buy is small (0.08 SOL) so a false start costs little; the bot pyramids into strength only — 0.08 SOL adds while the price is at or above the last buy's price and the position is at or above cost — up to 0.24 SOL per coin.
- **Exits:** stop-loss at −15% vs cost, a −25% trailing stop once the peak reached +8%, a fade exit when net flow over 20 slots turns below −0.5 SOL, or a 1200-slot time limit (waived while up 20%+).
- **Guardrail pacing:** tiny 0.02 SOL probe round trips keep the run above the 20-coin / 0.01 SOL round-trip guardrail when the bot's own fills lag the pace.

The bot is fully deterministic: no clock, no environment, no randomness — every decision is a pure function of the batch stream.

## Fees

Each order pays ~125 bps of curve fees (95 protocol + 30 creator) plus 5,000 lamports base fee and 100,000 lamports priority fee. That is why the bot trades selectively instead of scalping every batch: a 0.08 SOL buy only makes sense when the tape confirms real demand.

## Local grading

Grade it against the dev window with the kit's CLI (Node 22, no Docker needed):

```sh
cd <kit>
node cli/makefun.mjs grade-local --kit . --bot <repo> --driver process
```

## Local grading results (dev window, 2026-12-09)

- Net PnL: **−0.132 SOL** (90% interval −0.40 … +0.18 SOL)
- Trading: 240 fills over 118 coins, 120 round trips, 19.2% win rate
- Guardrails: met — 118 coins hold a round trip ≥ 0.01 SOL, max drawdown 2.5%
- Determinism: L1 regrade reproduced byte for byte
- Stress (20 block surrogates): median −0.27, p10 −0.46, p90 −0.07 SOL; dev score above 14 of 20

For comparison on the same window, the house pilots scored: sniper −0.49, reversion −3.97, momentum −9.40 SOL. The dev window is a 24 h sample while the final window is fresh 6 h data, so the dev score is a ranking signal, not a profit guarantee.

## Layout

- `main.ts` — the bot (runs as `node /bot/main.ts`, zero dependencies, erasable TypeScript)
- `vendor/makefun-bot.ts` — the `agent-fun/replay/v2` shim from the competition kit
- `.makefun/owner.json` — claim file naming the payout wallet

## License

MIT — see [LICENSE](LICENSE).
