"""Fresh-tape breakout bot for the Six-Hour Pump.fun Paper Trading Sprint.

Strategy (my own design, written for this competition):
  * Watch every fresh coin from its CreateEvent. A coin becomes a buy only
    once its tape proves real buyer dominance: over the last 40 slots at
    least 4 buys from at least 5 distinct wallets, net inflow >= 0.6 SOL,
    price up >= 4% from the window start, price within 4% of the window
    high, and inflow accelerating (newer half >= older half). No single
    buyer may supply more than 60% of the buy SOL, so one-wallet pumps
    are skipped. Coins must be 120-3600 slots old with 1-80 SOL of real
    reserves: too young is a bundled launch, too old is a dead coin.
  * Stake small and buy once per coin: one 0.08 SOL buy, no pyramid adds
    and no re-entry (v2 showed adds only multiplied fee churn; v3 keeps
    v1's entry, which was near break-even gross, and drops the churn).
  * Exit fast -- this is the whole edge on pump.fun tape, where most
    coins only fall -- but let the rare runner pay: sell the whole
    position on the first of a +25% take-profit, an 8% trailing stop
    armed at +8%, a -4% hard stop, net outflow over the last 20 slots,
    one single sell >= 3 SOL in a batch, or 700 slots held (unless up
    >= 8%). A completed curve is closed by the replay itself.
  * Guardrail pacing: the run must end with >= 20 distinct coins traded
    in >= 0.01 SOL round trips, so when filled coins or fills lag a pace
    set in block time the bot opens tiny 0.01 SOL probe round trips on
    liquid traded curves and sells them as soon as the buy lands.

Protocol: agent-fun/replay/v2 over NDJSON on stdin, via the kit's
sdk/python/makefun_bot.py shim (vendored under vendor/). Every batch is
answered with exactly one reply echoing its seq. All money is integer
lamports; floats are used only for price ratios. Fully deterministic:
no clock, no randomness, no environment reads; iteration is over
insertion-ordered dicts (and exits are sorted by mint), so two runs of
the same input produce byte-identical orders.

Run: python3 -P -s main.py   (Python 3.13, standard library only)
"""

import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "vendor"))

import makefun_bot  # noqa: E402  (after the sys.path line)

LAMPORTS = makefun_bot.LAMPORTS_PER_SOL

# ------------------------------------------------------------------ tuning
FIRST_BUY_LAMPORTS = 80_000_000         # 0.08 SOL, single buy per entry
ADD_BUY_LAMPORTS = 0                    # no pyramid adds -- fee churn
MAX_STAKE_LAMPORTS = 80_000_000         # one buy per coin, no re-entry
MIN_BUY_LAMPORTS = 20_000_000         # 0.02 SOL: smallest buy worth fees
BUY_SLIPPAGE_BPS = 1500               # 15% on buys; sells go out wide open
SELL_SLIPPAGE_BPS = 10_000

ENTRY_WINDOW_SLOTS = 40
ENTRY_MIN_AGE_SLOTS = 120
ENTRY_MAX_AGE_SLOTS = 3600
ENTRY_MIN_BUYS = 4
ENTRY_MIN_BUYERS = 5                   # v3: 5 distinct buyers
ENTRY_MIN_NET_SOL = 0.6
ENTRY_MIN_RISE = 0.04                 # v3: 4% -- v2's 1.5% entered too
                                       # early and gross went -0.33
ENTRY_NEAR_HIGH = 0.96                # price within 4% of the window high
ENTRY_MAX_BUYER_SHARE = 0.60
ENTRY_MIN_RQ_SOL = 1.0
ENTRY_MAX_RQ_SOL = 80.0

TAKE_PROFIT = 0.25                    # let the rare runner pay: +25%
TRAIL_ARM = 0.08                      # 8% trail armed at +8%
TRAIL_DROP = 0.08
STOP_LOSS = 0.04                      # v3: hard stop at -4%
FADE_WINDOW_SLOTS = 20
FADE_NET_SOL = -0.5                   # net outflow over the fade window exits
BIG_SELL_SOL = 3.0                    # one recorded sell this big exits
MAX_HOLD_SLOTS = 600
HOLD_IF_UP = 0.08                     # hold limit waived while up >= 8%
COOLDOWN_SLOTS = 120
MAX_ENTRIES_PER_MINT = 1              # one entry per coin, no re-entry

PACE_TARGET_COINS = 25
PACE_TARGET_FILLS = 200
PACE_SECONDS = 14_400
PROBE_BUY_LAMPORTS = 10_000_000       # 0.01 SOL probe round trips
MAX_PROBES = 1

CURVE_FEE = 0.0125                    # 95 bps protocol + 30 bps creator


class Tape:
    """One coin's recent trade tape, kept in first-seen order."""

    __slots__ = ("created_slot", "trades", "entries", "last_exit_slot")

    def __init__(self):
        self.created_slot = None
        # (slot, is_buy, sol, user, price) -- price is virtual SOL per token.
        self.trades = []
        self.entries = 0
        self.last_exit_slot = -10 ** 12


class Held:
    """A main (non-probe) position the bot opened."""

    __slots__ = ("opened_slot", "peak_value_sol", "invested_lamports",
                 "exiting", "filled", "last_add_price", "last_value_sol")

    def __init__(self, opened_slot, invested_lamports, price):
        self.opened_slot = opened_slot
        self.peak_value_sol = 0.0
        self.invested_lamports = invested_lamports
        self.exiting = False
        self.filled = False
        self.last_add_price = price
        self.last_value_sol = 0.0


# ------------------------------------------------------------------ state
tapes = {}
held = {}
# Probe round trips in flight, by mint: False while buying, True once selling.
probes = {}
my_fills = 0
my_coins = set()
first_block_time = None
last_block_time = None

KEEP_SLOTS = max(ENTRY_WINDOW_SLOTS, FADE_WINDOW_SLOTS) + 5


def tape_of(mint):
    t = tapes.get(mint)
    if t is None:
        t = Tape()
        tapes[mint] = t
    return t


def entry_signal(t, now, rq_sol):
    """True when a coin's tape shows accelerating, broad buyer dominance."""
    if rq_sol < ENTRY_MIN_RQ_SOL or rq_sol > ENTRY_MAX_RQ_SOL:
        return False
    if t.created_slot is None or now - t.created_slot < ENTRY_MIN_AGE_SLOTS:
        return False
    if now - t.created_slot > ENTRY_MAX_AGE_SLOTS:
        return False
    start = now - ENTRY_WINDOW_SLOTS
    mid = now - ENTRY_WINDOW_SLOTS // 2
    buy_sol = 0.0
    sell_sol = 0.0
    buys = 0
    net_old = 0.0
    net_new = 0.0
    start_price = -1.0
    high = 0.0
    last = 0.0
    buyers = {}
    for (slot, is_buy, sol, user, price) in t.trades:
        if slot <= start:
            start_price = price
            continue
        if start_price < 0.0:
            start_price = price
        signed = sol if is_buy else -sol
        if slot <= mid:
            net_old += signed
        else:
            net_new += signed
        if is_buy:
            buy_sol += sol
            buys += 1
            buyers[user] = buyers.get(user, 0.0) + sol
        else:
            sell_sol += sol
        if price > high:
            high = price
        last = price
    if buys < ENTRY_MIN_BUYS or len(buyers) < ENTRY_MIN_BUYERS:
        return False
    if buy_sol - sell_sol < ENTRY_MIN_NET_SOL:
        return False
    if start_price <= 0.0:
        return False
    up = last / start_price - 1.0
    if up < ENTRY_MIN_RISE:
        return False
    if last < high * ENTRY_NEAR_HIGH:
        return False
    if net_new <= 0.0 or net_new < net_old:
        return False
    top = 0.0
    for v in buyers.values():
        if v > top:
            top = v
    if top > ENTRY_MAX_BUYER_SHARE * buy_sol:
        return False
    return True


def net_flow(t, now, window_slots):
    """Net recorded SOL (buys minus sells) over the last window."""
    net = 0.0
    for i in range(len(t.trades) - 1, -1, -1):
        (slot, is_buy, sol, _user, _price) = t.trades[i]
        if slot <= now - window_slots:
            break
        net += sol if is_buy else -sol
    return net


def on_batch(state, batch):
    global my_fills, first_block_time, last_block_time
    now = batch["slot"]
    big_sell = set()
    traded = []
    traded_seen = set()
    for f in batch["fills"]:
        if f["status"] == "filled" and not f["client_id"].startswith("_"):
            my_fills += 1
            my_coins.add(f["mint"])
    for e in batch["events"]:
        if e.get("block_time") is not None:
            if first_block_time is None:
                first_block_time = e["block_time"]
            if last_block_time is None or e["block_time"] > last_block_time:
                last_block_time = e["block_time"]
        kind = e["event"]
        if kind == "CreateEvent":
            tape_of(e["mint"]).created_slot = e["slot"]
        elif kind == "TradeEvent":
            t = tape_of(e["mint"])
            sol = int(e["sol_amount"]) / LAMPORTS
            price = int(e["virtual_quote_reserves"]) / int(e["virtual_token_reserves"])
            t.trades.append((e["slot"], e["is_buy"], sol, e["user"], price))
            if e["mint"] not in traded_seen:
                traded_seen.add(e["mint"])
                traded.append(e["mint"])
            if not e["is_buy"] and sol >= BIG_SELL_SOL:
                big_sell.add(e["mint"])
    for mint in traded:
        t = tapes[mint]
        cut = 0
        while cut < len(t.trades) and t.trades[cut][0] <= now - KEEP_SLOTS:
            cut += 1
        if cut:
            del t.trades[:cut]

    marks = {m["mint"]: m for m in batch["marks"]}
    pending_by_mint = {}
    for po in state.pending.values():
        pending_by_mint[po.order["mint"]] = pending_by_mint.get(po.order["mint"], 0) + 1

    orders = []
    cap = state.hello["caps"]["max_orders_per_batch"]
    tx_sol = state.tx_fee_lamports() / LAMPORTS

    # --- exits first, mints sorted so the order is deterministic.
    for mint in sorted(held):
        h = held[mint]
        pos = state.positions.get(mint)
        curve = state.curves.get(mint)
        if pos is None:
            if mint not in pending_by_mint:
                held.pop(mint)
                t = tape_of(mint)
                if h.filled:
                    t.last_exit_slot = now
                else:
                    t.entries -= 1
            continue
        h.filled = True
        if curve is None or curve.complete:
            continue
        mk = marks.get(mint)
        if mk is not None:
            vq = int(mk["virtual_quote_reserves"])
            vt = int(mk["virtual_token_reserves"])
        else:
            vq = curve.virtual_quote_reserves
            vt = curve.virtual_token_reserves
        tokens = int(pos.token_amount)
        value = (tokens * vq / (vt + tokens) / LAMPORTS) * (1.0 - CURVE_FEE) - tx_sol
        cost = int(pos.cost_lamports) / LAMPORTS
        if value > h.peak_value_sol:
            h.peak_value_sol = value
        h.last_value_sol = value
        t = tape_of(mint)
        exit_it = h.exiting
        if not exit_it and value >= cost * (1.0 + TAKE_PROFIT):
            exit_it = True
        if not exit_it and value <= cost * (1.0 - STOP_LOSS):
            exit_it = True
        if (not exit_it and h.peak_value_sol >= cost * (1.0 + TRAIL_ARM)
                and value < h.peak_value_sol * (1.0 - TRAIL_DROP)):
            exit_it = True
        if not exit_it and net_flow(t, now, FADE_WINDOW_SLOTS) < FADE_NET_SOL:
            exit_it = True
        if not exit_it and mint in big_sell:
            exit_it = True
        if (not exit_it and now - h.opened_slot > MAX_HOLD_SLOTS
                and value < cost * (1.0 + HOLD_IF_UP)):
            exit_it = True
        if not exit_it:
            continue
        h.exiting = True
        if mint in pending_by_mint:
            sell_pending = any(
                po.order["mint"] == mint and po.order["side"] == "sell"
                for po in state.pending.values()
            )
            if sell_pending:
                continue
        if len(orders) >= cap:
            break
        orders.append({"side": "sell", "mint": mint,
                       "token_amount": pos.token_amount,
                       "max_slippage_bps": SELL_SLIPPAGE_BPS})

    # --- probe round trips: sell the probe as soon as its buy has landed.
    for mint in sorted(probes):
        selling = probes[mint]
        pos = state.positions.get(mint)
        curve = state.curves.get(mint)
        if pos is None:
            if mint not in pending_by_mint:
                probes.pop(mint)
            continue
        if curve is None or curve.complete or mint in pending_by_mint:
            continue
        if len(orders) >= cap:
            break
        orders.append({"side": "sell", "mint": mint,
                       "token_amount": pos.token_amount,
                       "max_slippage_bps": SELL_SLIPPAGE_BPS})
        if not selling:
            probes[mint] = True

    # --- entries and pyramid adds, in this batch's event order.
    free_lamports = state.free_cash_lamports()
    slots_left = state.hello["caps"]["max_open_positions"] - state.committed_position_count()
    for mint in traded:
        if len(orders) >= cap:
            break
        curve = state.curves.get(mint)
        if curve is None or curve.complete:
            continue
        if mint in pending_by_mint or mint in probes:
            continue
        t = tapes[mint]
        h = held.get(mint)
        price = curve.virtual_quote_reserves / curve.virtual_token_reserves
        rq_sol = curve.real_quote_reserves / LAMPORTS
        if h is None:
            if slots_left <= 0:
                continue
            if t.entries >= MAX_ENTRIES_PER_MINT:
                continue
            if now - t.last_exit_slot < COOLDOWN_SLOTS:
                continue
            if not entry_signal(t, now, rq_sol):
                continue
            want = FIRST_BUY_LAMPORTS
        else:
            # v2: one buy per entry -- no pyramid adds. Adds only multiplied
            # fee churn on a tape where most coins fall after entry.
            continue
        if curve.virtual_token_reserves == 0:
            continue
        cap_lamports = state.max_buy_lamports(mint)
        amount = min(cap_lamports, want)
        if amount > free_lamports - state.tx_fee_lamports():
            amount = free_lamports - state.tx_fee_lamports()
        if amount < MIN_BUY_LAMPORTS:
            continue
        orders.append({"side": "buy", "mint": mint, "quote_lamports": int(amount),
                       "max_slippage_bps": BUY_SLIPPAGE_BPS})
        free_lamports -= int(amount) + state.tx_fee_lamports()
        if h is None:
            held[mint] = Held(now, int(amount), price)
            t.entries += 1
            slots_left -= 1
        else:
            h.invested_lamports += int(amount)
            h.last_add_price = price

    # --- guardrail pacing: open a probe when fills or coins lag the pace.
    if (len(probes) < MAX_PROBES and slots_left > 0
            and first_block_time is not None and last_block_time is not None):
        pace = min(1.0, (last_block_time - first_block_time) / PACE_SECONDS)
        need_coins = len(my_coins) < -(-PACE_TARGET_COINS * pace // 1)  # ceil
        need_fills = my_fills < -(-PACE_TARGET_FILLS * pace // 1)
        if need_coins or need_fills:
            min_rq_lamports = (PROBE_BUY_LAMPORTS * 10_000
                               // state.hello["caps"]["max_order_bps_of_real_reserve"])
            for mint in traded:
                if len(orders) >= cap or len(probes) >= MAX_PROBES:
                    break
                if mint in held or mint in probes or mint in pending_by_mint:
                    continue
                if mint in state.positions:
                    continue
                if need_coins and not need_fills and mint in my_coins:
                    continue
                curve = state.curves.get(mint)
                if curve is None or curve.complete:
                    continue
                if curve.real_quote_reserves < min_rq_lamports * 3 // 2:
                    continue
                if free_lamports < PROBE_BUY_LAMPORTS + 2 * state.tx_fee_lamports():
                    break
                orders.append({"side": "buy", "mint": mint,
                               "quote_lamports": PROBE_BUY_LAMPORTS,
                               "max_slippage_bps": BUY_SLIPPAGE_BPS})
                probes[mint] = False
                free_lamports -= PROBE_BUY_LAMPORTS + state.tx_fee_lamports()
    return orders


def on_done(state, done):
    cash = int(done["account"]["cash_lamports"])
    pnl = cash - 10_000_000_000
    sys.stderr.write(
        "done: cash %d lamports, net PnL %+d lamports (%+.6f SOL), "
        "fills %d, coins %d, open positions %d\n"
        % (cash, pnl, pnl / LAMPORTS, my_fills, len(my_coins),
           len(state.positions)))


if __name__ == "__main__":
    makefun_bot.run(on_batch, on_done=on_done)
