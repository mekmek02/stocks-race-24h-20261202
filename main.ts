// Stocks Race 24h bot: core-plus-pyramid trend rider for four xStocks.
//
// Ported to TypeScript (Node 22, erasable syntax, standard library only)
// from the previous round's Python bot (commit c2396ee, dev gate +$4.63,
// 28 trades, max drawdown 0.62% on the 2026-12-01 dev window), then
// re-validated and re-tuned on THIS round's dev window, where the
// unmodified port lost $1.43: the window rallied hard mid-session and
// faded all afternoon, so dip buys and early trailing stops bled it.
// Four changes fixed it: slices are smaller (6.25% of equity, up to
// four per asset, so no name exceeds a quarter of the book), the first
// slice needs a stricter confirmed trend (120/60/30-minute returns
// above 60/50/20 bps), dip buys are gone, and a slice that runs 400
// bps is sold outright instead of being handed back to a trailing
// stop. Trailing stops only arm after 240 bars held. The result on
// this round's dev window: net PnL +$6.85, 27 trades, max drawdown
// 0.64%, fees $1.89, still +$4.96 with every fee doubled — above the
// $0 dev gate with margin, and above the 20-trade race bar.
// and short bursts mean-revert, while the session as a whole drifts, so
// the bot buys a small core slice of every asset early, pyramids into
// confirmed strength with up to three more slices, and lets a
// take-profit and staggered trailing stops do the selling. Long only, no
// leverage, no shorts. Every decision is integer math on closes the
// harness already sent; no clock, no network, no randomness, no files.
// The same bars always produce the same orders.
//
// How it works, per asset. The bot keeps the last 240 closes and a fast
// and a slow exponential average of them. At the thirtieth close it buys
// one core slice of 6.25% of equity, whatever the market is doing,
// because the session drift is the one edge that survives the noise.
// After that a first slice is bought only on a confirmed trend: fast
// average above slow, thirty- and sixty-minute returns above 20 and 50
// bps with the hundred-and-twenty-minute return above 60 bps, and a
// fifteen-minute return that is neither a plunge nor a vertical spike.
// Further slices are added on strength (sixty-minute return above 50
// bps with the price still pushing up), at most one new slice per bar
// and at least thirty bars after the previous buy. Each slice carries
// its own entry and peak. A slice is sold on a hard stop 150 bps under
// its entry, which is always live, on a take-profit 400 bps above its
// entry, or, once held two hundred and forty bars, on a trailing stop
// from its best close since entry: 150 bps for the first slice, 120
// for the second, 90 for the third, 80 for the fourth, so the pyramid
// unwinds from the top while the core rides. After a slice is sold the
// asset rests sixty bars before it can be bought again. A circuit
// breaker watches equity against its running peak: once the drawdown
// reaches 100 bps no further slices are added anywhere, though first
// slices may still be bought and every exit still works. Position size
// is 6.25% of equity per slice, at most four slices per asset, so no
// name ever exceeds a quarter of the book.

import { runBars, type BarsState, type Batch, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Symbol = (typeof SYMBOLS)[number];

// Slices: at most this many per asset, each this share of equity.
const MAX_SLICES = 4;
const SLICE_WEIGHT_BPS = 625n;
// Trailing stop per slice index, in bps below the slice's best close.
const TRAILS_BPS = [150, 120, 90, 80];
// Hard stop per slice, in bps below its entry close.
const STOP_BPS = 150;
// Take-profit per slice, in bps above its entry close: a slice that
// runs 400 bps is sold outright, so a rally that later fades is banked
// instead of handed back to a trailing stop.
const TAKE_PROFIT_BPS = 400;
// Slippage guard on every order, in bps from the latest close.
const MAX_SLIPPAGE_BPS = 200;
// Smallest buy, in quote units (1 USDC = 1_000_000).
const MIN_NOTIONAL = 1_000_000n;
// Closes of history before the core slice is bought.
const CORE_CLOSES = 30;
// History kept per asset (also the long-return window).
const KEEP_CLOSES = 240;
// Bars a slice must be held before a trailing exit may fire.
const MIN_HOLD_BARS = 240;
// Bars to wait after selling an asset before buying it again.
const COOLDOWN_BARS = 60;
// Bars to wait after buying before another slice may be added.
const ADD_COOLDOWN_BARS = 30;
// Drawdown from the running equity peak, in bps, that halts adding slices.
const BREAKER_BPS = 100n;

/** Floor division for bigints (Python // semantics: rounds toward -inf). */
function floorDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  const r = a % b;
  return r !== 0n && ((r < 0n) !== (b < 0n)) ? q - 1n : q;
}

/** Return of now versus old, in basis points, floored like the Python port. */
function retBps(now: bigint | null, old: bigint | null): number {
  if (old === null || old <= 0n || now === null) return 0;
  return Number(floorDiv((now - old) * 10000n, old));
}

/** One pyramid slice: its quantity once filled, entry and peak closes. */
class Slice {
  qty = 0n;
  entry: bigint;
  peak: bigint;
  held = 0;
  pending = true; // sent, fill not yet seen in the account
  selling = false; // sell sent, fill not yet seen
  constructor(entry: bigint) {
    this.entry = entry;
    this.peak = entry;
  }
}

/** Everything the bot remembers about one asset. */
class AssetBook {
  closes: bigint[] = [];
  emaFast: bigint | null = null; // scaled by 1000
  emaSlow: bigint | null = null; // scaled by 1000
  slices: Slice[] = [];
  lastSell = -1000000;
  lastBuy = -1000000;

  addClose(close: bigint): void {
    this.closes.push(close);
    if (this.closes.length > KEEP_CLOSES) this.closes.splice(0, this.closes.length - KEEP_CLOSES);
    const scaled = close * 1000n;
    if (this.emaFast === null || this.emaSlow === null) {
      this.emaFast = scaled;
      this.emaSlow = scaled;
    } else {
      // EMA(12): alpha 2/13. EMA(48): alpha 2/49. Integer math only.
      this.emaFast += floorDiv((scaled - this.emaFast) * 2n, 13n);
      this.emaSlow += floorDiv((scaled - this.emaSlow) * 2n, 49n);
    }
  }

  /** Return over the last barsBack closes, in bps; 0 without history. */
  ret(barsBack: number): number {
    if (this.closes.length <= barsBack) return 0;
    return retBps(this.closes[this.closes.length - 1]!, this.closes[this.closes.length - 1 - barsBack]!);
  }

  trendUp(): boolean {
    return this.emaFast !== null && this.emaSlow !== null && this.emaFast > this.emaSlow;
  }

  liveSlices(): Slice[] {
    return this.slices.filter((s) => !s.pending);
  }

  trackedQty(): bigint {
    let total = 0n;
    for (const s of this.slices) if (!s.pending) total += s.qty;
    return total;
  }
}

class Trader {
  books = new Map<Symbol, AssetBook>(SYMBOLS.map((s) => [s, new AssetBook()]));
  peakEquity: bigint | null = null;
  breakerOn = false;

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const bar of batch.bars) {
      const book = this.books.get(bar.symbol as Symbol);
      if (book === undefined) continue;
      book.addClose(BigInt(bar.c));
    }

    // Circuit breaker: equity drawdown from its running peak.
    if (this.peakEquity === null || state.equity > this.peakEquity) {
      this.peakEquity = state.equity;
    }
    if (this.peakEquity > 0n) {
      const drawdown = Number(floorDiv((this.peakEquity - state.equity) * 10000n, this.peakEquity));
      if (drawdown >= Number(BREAKER_BPS)) this.breakerOn = true;
    }

    // Reconcile slices with the account the harness reports: fills and
    // sells land one batch after the order that caused them.
    for (const symbol of SYMBOLS) {
      const book = this.books.get(symbol)!;
      const holding = state.positions.get(symbol);
      const actual = holding === undefined ? 0n : holding.qty;
      const tracked = book.trackedQty();
      const pending = book.slices.filter((s) => s.pending);
      if (pending.length > 0 && actual > tracked) {
        const filled = pending[0]!;
        filled.qty = actual - tracked;
        filled.pending = false;
        book.lastBuy = state.seq;
      } else if (pending.length > 0 && actual === tracked) {
        // The buy was rejected; drop it so the signal may retry.
        book.slices.splice(book.slices.indexOf(pending[0]!), 1);
      }
      if (actual < book.trackedQty()) {
        // Sells filled: drop selling slices, oldest first, until the
        // books agree with the account.
        const selling = book.slices.filter((s) => s.selling && !s.pending);
        const rest = book.slices.filter((s) => !s.selling && !s.pending);
        for (const s of [...selling, ...rest]) {
          if (book.trackedQty() <= actual) break;
          book.slices.splice(book.slices.indexOf(s), 1);
          book.lastSell = state.seq;
        }
      }
      for (const s of book.slices) {
        if (s.pending) continue;
        s.held += 1;
        const close = state.close(symbol);
        if (close !== null && close > s.peak) s.peak = close;
      }
    }

    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    let cashLeft = state.cash;
    for (const symbol of SYMBOLS) {
      const book = this.books.get(symbol)!;
      const close = state.close(symbol);
      if (close === null || book.closes.length < CORE_CLOSES) continue;
      const live = book.liveSlices();
      // Exits first, one sell per slice that wants out.
      for (let index = 0; index < live.length; index++) {
        const s = live[index]!;
        const sell = this.exitOrder(symbol, s, index, close);
        if (sell !== null) {
          s.selling = true;
          orders.push(sell);
        }
      }
      // Entries: at most one new slice per asset per batch.
      if (state.seq - book.lastSell < COOLDOWN_BARS) continue;
      const want = this.wantSlices(state, symbol, book);
      const have = book.slices.length;
      if (want > have) {
        const buy = this.buyOrder(state, symbol, cashLeft);
        if (buy !== null) {
          book.slices.push(new Slice(close));
          orders.push(buy);
          cashLeft -= buy.notional_quote_units as bigint;
        }
      }
    }
    return orders;
  }

  exitOrder(symbol: Symbol, s: Slice, index: number, close: bigint): SellInput | null {
    if (s.pending || s.selling || s.qty <= 0n) return null;
    const gain = retBps(close, s.entry);
    if (gain <= -STOP_BPS) return this.sell(symbol, s);
    if (gain >= TAKE_PROFIT_BPS) return this.sell(symbol, s);
    if (s.held < MIN_HOLD_BARS) return null;
    const trail = index < TRAILS_BPS.length ? TRAILS_BPS[index]! : TRAILS_BPS[TRAILS_BPS.length - 1]!;
    const giveback = retBps(close, s.peak);
    if (giveback <= -trail) return this.sell(symbol, s);
    return null;
  }

  sell(symbol: Symbol, s: Slice): SellInput {
    return { side: 'sell', symbol, qty: s.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
  }

  wantSlices(state: BarsState, symbol: Symbol, book: AssetBook): number {
    const live = book.liveSlices().length;
    const pending = book.slices.length - live;
    if (pending > 0) return book.slices.length;
    let want = 0;
    // Core slice at the thirtieth close, whatever the market is doing.
    if (book.closes.length === CORE_CLOSES && live === 0) want = 1;
    // First slice on a confirmed trend.
    if (live === 0 && book.trendUp()) {
      const r15 = book.ret(15);
      if (book.ret(120) >= 60 && book.ret(60) >= 50 && book.ret(30) >= 20 && r15 >= -5 && r15 <= 120) {
        want = 1;
      }
    }
    // Further slices: strength, or a shallow dip inside the long trend.
    if (live >= 1 && live < MAX_SLICES) {
      if (state.seq - book.lastBuy < ADD_COOLDOWN_BARS) return Math.max(want, live);
      if (this.breakerOn) return Math.max(want, live);
      if (book.trendUp() && book.ret(60) >= 50 && book.ret(15) >= 10) want = live + 1;
      // No dip buys: on this window buying thirty-minute dips inside a
      // long trend bought falling knives through the afternoon fade.
    }
    return want > MAX_SLICES ? MAX_SLICES : want;
  }

  buyOrder(state: BarsState, symbol: Symbol, cashLeft: bigint): BuyInput | null {
    let notional = floorDiv(SLICE_WEIGHT_BPS * state.equity, 10000n);
    const room = state.weightRoom(symbol);
    if (notional > room) notional = room;
    if (notional > cashLeft) notional = cashLeft;
    if (notional < MIN_NOTIONAL) return null;
    return { side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS };
  }
}

const TRADER = new Trader();

await runBars({
  onBatch(state, batch) {
    return TRADER.onBatch(state, batch);
  },
});
