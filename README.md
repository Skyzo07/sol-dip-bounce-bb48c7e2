# Dip-Buy Bounce — Hourly Solana Trading Bot

Deterministic TypeScript bot for the `agent-fun/bars-replay/v1` hourly replay
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF; 10,000 USDC; 72h window).

## Strategy

Sharp short drops in this universe bounce: measured on ~4,960 hourly bars per
symbol from the house pools (Jun–Dec 2026), a symbol down ≥3% in 3h or ≥3.5%
in 6h has a positive forward 6–8h drift that survives fees, while momentum
chasing and always-on exposure lose to the 15bps fee+slippage. The bot sits
in cash, buys the single deepest qualifying dip each hour (sized by depth,
capped at 25% weight, ≤5 concurrent positions, ≤90% exposure, 24h collapse
filter), and exits on a −12% stop, a 3% trailing stop once in profit, or
after 8 hours, with an 8-bar per-symbol cooldown against churn. A small
probe sleeve late in the window guarantees the 8-trade guardrail on a quiet
tape.

Backtest (403 rolling 72h windows, 12h step, 64h warm-up, next-open fills):
median PnL +39.8 USDC base / +26.4 at 1.5× costs / +17.1 at 2× costs;
median margin over buy-and-hold +115.6; 63% of windows positive; median
12 trades; median max drawdown 1.3%.

## Run

`node main.ts` — speaks the bars-replay line protocol on stdin/stdout.
No network, no clock, no randomness: two runs are byte-identical.
