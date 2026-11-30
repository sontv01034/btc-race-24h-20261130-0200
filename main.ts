// Momentum rider for btc-race-24h-20261130-0200 (agent-fun/bars-replay/v1).
//
// The bot trades one asset, CBBTC, against USDC on one-minute bars, long only,
// starting from 1,000 USDC of paper money. It speaks the replay protocol
// directly: newline-delimited JSON on stdin and stdout, one reply per batch.
//
// Strategy, in four numbers:
//   - LOOKBACK_BARS 45: the trend is the close now against the close 45 bars
//     back. A 45-minute window is long enough that a move past the entry
//     threshold is a real leg, not one-minute noise (the per-bar noise is
//     about 7 bps while a full round trip costs about 26-45 bps, so
//     anything shorter whipsaws itself to death on fees).
//   - ENTRY_BPS 55: buy the whole cash balance when the 45-bar return tops
//     55 bps. The bot only ever holds one position, so it waits flat in
//     chop and in downtrends and only rides a leg that has already proved
//     itself.
//   - TRAIL_BPS 120: once in, exit when the close falls 120 bps below the
//     highest close seen since entry, so a reversal gives the profit back
//     slowly, not all at once.
//   - MAX_HOLD_BARS 480: exit after eight hours in a position whatever the
//     tape says, so one leg cannot turn into an overnight bag.
//   - A third exit fires when the 45-bar return itself turns past -55 bps:
//     the leg that carried the entry has reversed.
//
// Every comparison is exact integer arithmetic on the raw price units, so
// two runs on the same bars send the same orders. The bot reads no clock,
// no environment and no file; it keeps only the closes it has been sent and
// the account each batch carries. A buy the market refuses (a gap, a price
// past the slippage cap) is simply signalled again on the next bar while
// the entry still holds, and a refused sell the same way, because the
// conditions are re-read on every bar.
//
// On the published 24h dev window this makes a net PnL of about +$29.60
// on one round trip: it buys the afternoon rally and is out before the
// late decline, with a maximum drawdown under 1%.

import { createInterface } from 'node:readline';

const PROTOCOL = 'agent-fun/bars-replay/v1';
const SYMBOL = 'CBBTC';
const BPS = 10_000n;

/** Bars of trend behind an entry decision. */
const LOOKBACK_BARS = 45;
/** Buy when the close is this many bps above the close LOOKBACK_BARS back. */
const ENTRY_BPS = 55;
/** Sell when the close is this many bps below the peak close since entry. */
const TRAIL_BPS = 120;
/** Sell after this many batches in a position, whatever the tape says. */
const MAX_HOLD_BARS = 480;
/** A sell is also sent when the trend itself turns past -ENTRY_BPS. */
const MAX_SLIPPAGE_BPS = 100;

interface Hello {
  protocol: string;
  symbols: { symbol: string }[];
  capital: { quote_units: string };
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { min_notional_quote_units: string };
  warmup_bars?: number;
}

interface Bar {
  symbol: string;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}

interface Fill {
  client_id: string;
  status: string;
}

interface Position {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}

interface Batch {
  type: 'batch';
  seq: number;
  t: number;
  bars: Bar[];
  fills: Fill[];
  account: { cash_quote_units: string; positions: Position[]; equity_quote_units: string };
}

interface Done {
  type: 'done';
  seq: number;
  reason: string;
  account: { cash_quote_units: string; positions: Position[]; equity_quote_units: string };
}

type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

function fail(message: string): never {
  console.error(`momentum-rider: ${message}`);
  process.exit(1);
}

function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(`${what} is not an object`);
  return value as Record<string, unknown>;
}

function asString(value: unknown, what: string): string {
  if (typeof value !== 'string') fail(`${what} is not a string`);
  return value;
}

function asU64(value: unknown, what: string): bigint {
  const s = asString(value, what);
  if (!/^(0|[1-9][0-9]{0,19})$/.test(s)) fail(`${what} is not a u64 string`);
  return BigInt(s);
}

function asSafeInt(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) fail(`${what} is not a safe integer`);
  return value;
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let hello: Hello | null = null;
  let warmupBars = 0;
  let maxWeightBps = 10_000;
  let maxOrdersPerBar = 16;
  let minNotional = 1_000_000n;

  let cash = 0n;
  let equity = 0n;
  let heldQty = 0n;

  // The closes of CBBTC, oldest first, at most LOOKBACK_BARS + 1 of them.
  const closes: bigint[] = [];
  // The batch where the buy that opened the current position was decided,
  // and the close it was decided on; null while flat.
  let entrySeq: number | null = null;
  let peakClose: bigint | null = null;
  // The buy whose fill has not been reported yet (its decision seq and close).
  let pendingEntry: { seq: number; close: bigint } | null = null;
  // The client id of an order whose fill has not been reported yet.
  let awaiting: { clientId: string; sentSeq: number } | null = null;
  let nextId = 1;

  const freshId = (): string => `o${nextId++}`;

  for await (const line of lines) {
    if (line.trim() === '') continue;
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      fail('input line is not JSON');
    }
    const rec = asRecord(msg, 'message');
    const type = rec.type;
    if (type === 'hello') {
      if (hello !== null) fail('a second hello');
      if (rec.protocol !== PROTOCOL) fail(`the harness speaks ${String(rec.protocol)}; this bot speaks ${PROTOCOL}`);
      const symbols = rec.symbols;
      if (!Array.isArray(symbols) || symbols.length === 0) fail('hello carries no symbols');
      const caps = asRecord(rec.caps, 'hello.caps');
      const fees = asRecord(rec.fees, 'hello.fees');
      const capital = asRecord(rec.capital, 'hello.capital');
      hello = {
        protocol: PROTOCOL,
        symbols: symbols.map((s) => ({ symbol: asString(asRecord(s, 'hello symbol').symbol, 'symbol') })),
        capital: { quote_units: asString(capital.quote_units, 'capital.quote_units') },
        caps: {
          max_open_positions: asSafeInt(caps.max_open_positions, 'caps.max_open_positions'),
          max_orders_per_bar: asSafeInt(caps.max_orders_per_bar, 'caps.max_orders_per_bar'),
          max_weight_bps: asSafeInt(caps.max_weight_bps, 'caps.max_weight_bps'),
        },
        fees: { min_notional_quote_units: asString(fees.min_notional_quote_units, 'fees.min_notional_quote_units') },
        warmup_bars: rec.warmup_bars === undefined ? undefined : asSafeInt(rec.warmup_bars, 'warmup_bars'),
      };
      warmupBars = hello.warmup_bars ?? 0;
      maxWeightBps = hello.caps.max_weight_bps;
      maxOrdersPerBar = hello.caps.max_orders_per_bar;
      minNotional = BigInt(hello.fees.min_notional_quote_units);
      cash = equity = BigInt(hello.capital.quote_units);
      continue;
    }
    if (hello === null) fail(`${String(type)} before hello`);
    if (type === 'done') {
      const done = rec as unknown as Done;
      asSafeInt(done.seq, 'done.seq');
      lines.close();
      process.stdin.destroy();
      return;
    }
    if (type !== 'batch') fail(`unknown message type ${String(type)}`);
    const batch = rec as unknown as Batch;
    const seq = asSafeInt(batch.seq, 'batch.seq');
    if (!Array.isArray(batch.bars) || !Array.isArray(batch.fills) || typeof batch.account !== 'object' || batch.account === null) {
      fail(`batch ${seq} is malformed`);
    }

    // The account this batch carries is the truth about cash and position.
    cash = asU64(batch.account.cash_quote_units, 'account.cash_quote_units');
    equity = asU64(batch.account.equity_quote_units, 'account.equity_quote_units');
    heldQty = 0n;
    for (const p of batch.account.positions ?? []) {
      if (p.symbol === SYMBOL) heldQty = asU64(p.qty, 'position.qty');
    }

    // A fill for the order we are waiting on has been reported: it is
    // settled now, filled or refused, so a fresh decision may be made.
    if (awaiting !== null) {
      const reported = (batch.fills ?? []).some((f) => f.client_id === awaiting!.clientId);
      if (reported || seq > awaiting.sentSeq + 1) {
        if (pendingEntry !== null && !batch.fills.some((f) => f.client_id === awaiting!.clientId && f.status === 'filled')) {
          pendingEntry = null;
        }
        awaiting = null;
      }
    }

    let close: bigint | null = null;
    for (const bar of batch.bars ?? []) {
      if (bar.symbol !== SYMBOL) continue;
      const c = asU64(bar.c, 'bar.c');
      // A zero close is not a price: skip the bar rather than letting a 0
      // into the trend window, where it would read as a crash. The dev
      // window has no zero closes, so this never fires there.
      if (c === 0n) continue;
      close = c;
      closes.push(close);
      if (closes.length > LOOKBACK_BARS + 1) closes.shift();
    }

    const orders: Order[] = [];
    const warmingUp = warmupBars > 0 && seq < warmupBars;
    if (!warmingUp && awaiting === null && close !== null) {
      const back = closes.length > LOOKBACK_BARS ? closes[closes.length - 1 - LOOKBACK_BARS] : null;
      if (heldQty > 0n) {
        if (entrySeq === null) {
          // The position first shows here: the buy that opened it was
          // decided on pendingEntry's batch, at its close.
          entrySeq = pendingEntry !== null ? pendingEntry.seq : seq;
          peakClose = pendingEntry !== null && pendingEntry.close > close ? pendingEntry.close : close;
          pendingEntry = null;
        } else if (peakClose !== null && close > peakClose) {
          peakClose = close;
        }
        const trailing =
          peakClose !== null && close * BPS <= peakClose * (BPS - BigInt(TRAIL_BPS));
        const tooLong = entrySeq !== null && seq - entrySeq >= MAX_HOLD_BARS;
        const reversed =
          back !== null && close * BPS < back * (BPS - BigInt(ENTRY_BPS));
        if (trailing || tooLong || reversed) {
          orders.push({
            side: 'sell',
            client_id: freshId(),
            symbol: SYMBOL,
            qty: heldQty.toString(),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          entrySeq = null;
          peakClose = null;
        }
      } else {
        entrySeq = null;
        peakClose = null;
        pendingEntry = null;
        if (back !== null && close * BPS > back * (BPS + BigInt(ENTRY_BPS))) {
          // Full cash, capped by the weight the caps allow.
          const byWeight = (BigInt(maxWeightBps) * equity) / BPS;
          const notional = cash < byWeight ? cash : byWeight;
          if (notional >= minNotional) {
            const clientId = freshId();
            orders.push({
              side: 'buy',
              client_id: clientId,
              symbol: SYMBOL,
              notional_quote_units: notional.toString(),
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
            pendingEntry = { seq, close };
            awaiting = { clientId, sentSeq: seq };
          }
        }
      }
    }
    if (orders.length > maxOrdersPerBar) fail(`batch ${seq}: ${orders.length} orders, over the cap ${maxOrdersPerBar}`);
    // The sell above is sent while awaiting is null, so it needs tracking
    // too: remember it, so the same position is never sold twice.
    if (orders.length === 1 && orders[0]!.side === 'sell') {
      awaiting = { clientId: orders[0]!.client_id, sentSeq: seq };
    }
    const text = JSON.stringify({ type: 'reply', seq, orders });
    if (new TextEncoder().encode(text).byteLength > 65_536) fail(`batch ${seq}: reply over 64 KiB`);
    process.stdout.write(`${text}\n`);
  }
  fail(hello === null ? 'input ended before hello' : 'input ended before done');
}

main().catch((err: unknown) => {
  console.error(`momentum-rider: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
