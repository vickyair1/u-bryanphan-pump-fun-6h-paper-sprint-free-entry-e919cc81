import type { Batch, BotState, OrderInput } from './vendor/agentfun-bot.ts';

const LAMPORTS = 1_000_000_000;
const TX_FEE_SOL = 0.000105;
const FEE_RATE = 0.0125;

const R = {
  lo: 32, hi: 80, age: 40, dipLevel: 0.86, pkFrac: 0.9,
  flowMin: 0.6, buyersMin: 3, creatorBuyMax: 2.0, creatorRecovery: 100,
  first: 0.3, cap: 4.2, capLow: 1.9, capRq: 45, fastBuild: 2.2, addStep: 1.04,
  stop: 0.78, drop: 0.88, trail: 0.35, hold: 4000, stall: 300,
  tp1: 1.5, tp1Frac: 0.35, tp2: 2.2, tp2Frac: 0.5,
  bankRq: 72, bankSlots: 140, bankFrac: 0.5,
};
const P = {
  lo: 6, hi: 32, age: 30, cMin: 0.05, cMax: 2.0, flowMin: 0.3, buyersMin: 3,
  probe: 0.15, cap: 2.5, loadRq: 32, prog: 1.1, addStep: 1.05,
  stop: 0.85, drop: 0.88, trail: 0.35, stall: 250, hold: 3500,
};
const B = { ticket: 0.02, target: 26, hold: 80, tp: 1.04, stop: 0.94 };
const SLIP_BUY = 250;
const DD_HALF = 0.25;
const DD_STOP = 0.42;

type Sleeve = 'R' | 'P' | 'B';

interface FlowTick { slot: number; q: number; user: string; buy: boolean }

interface MintFeat {
  createdSlot: number;
  creator: string;
  creatorBuy: number;
  creatorSold: boolean;
  lastCreatorSell: number;
  peakPx: number;
  hadDip: boolean;
  px: number;
  rq: number;
  trades: number;
  complete: boolean;
  flow: FlowTick[];
  qOff: number;
  tOff: number;
}

interface PosMeta {
  sleeve: Sleeve;
  entryRq: number;
  entrySlot: number;
  peakRq: number;
  peakEqr: number;
  tpStage: number;
  spent: number;
  roundSpent: number;
  lastAddRq: number;
}

export class DipProofRider {
  private feats = new Map<string, MintFeat>();
  private metas = new Map<string, PosMeta>();
  private counted = new Set<string>();
  private enteredAny = new Set<string>();
  private enteredR = new Set<string>();
  private enteredGP = new Set<string>();
  private peakEquity = 10;

  private feat(mint: string): MintFeat {
    let f = this.feats.get(mint);
    if (!f) {
      f = {
        createdSlot: -1, creator: '', creatorBuy: 0, creatorSold: false,
        lastCreatorSell: -1_000_000_000, peakPx: 0, hadDip: false, px: 0,
        rq: 0, trades: 0, complete: false, flow: [], qOff: 0, tOff: 0,
      };
      this.feats.set(mint, f);
    }
    return f;
  }

  private shifted(state: BotState, mint: string): { vq: number; vt: number; rq: number; rt: number } {
    const c = state.curves.get(mint);
    const f = this.feat(mint);
    if (!c) return { vq: 0, vt: 0, rq: 0, rt: 0 };
    const vq = Number(c.virtual_quote_reserves) / LAMPORTS;
    const vt = Number(c.virtual_token_reserves);
    const rq = Number(c.real_quote_reserves) / LAMPORTS;
    const rt = Number(c.real_token_reserves);
    let share = 1;
    if (f.qOff < 0 && rq + f.qOff < 0) share = Math.min(share, rq / -f.qOff);
    if (f.tOff > 0 && rt - f.tOff < 0) share = Math.min(share, rt / f.tOff);
    return { vq: vq + f.qOff * share, vt: vt - f.tOff * share, rq: rq + f.qOff * share, rt: rt - f.tOff * share };
  }

  private markRatio(state: BotState, mint: string): number {
    const holding = state.positions.get(mint);
    const meta = this.metas.get(mint);
    if (!holding || !meta || holding.cost_lamports <= 0n) return 1;
    const s = this.shifted(state, mint);
    if (s.vt <= 0) return 1;
    const markSol = (Number(holding.token_amount) * (s.vq / s.vt));
    return markSol / (Number(holding.cost_lamports) / LAMPORTS);
  }

  private liquidation(state: BotState, mint: string): number {
    const holding = state.positions.get(mint);
    if (!holding) return 0;
    const s = this.shifted(state, mint);
    const t = Number(holding.token_amount);
    if (t <= 0 || s.vt + t <= 0) return 0;
    let q = (t * s.vq) / (s.vt + t);
    if (q > s.rq) q = s.rq;
    const v = q * (1 - FEE_RATE);
    return v > TX_FEE_SOL ? v - TX_FEE_SOL : 0;
  }

  private pendingBuySol(state: BotState, mint: string): number {
    let sum = 0;
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy' && p.order.mint === mint) sum += Number(p.order.quote_lamports) / LAMPORTS;
    }
    return sum;
  }

  private hasPendingSell(state: BotState, mint: string): boolean {
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell' && p.order.mint === mint) return true;
    }
    return false;
  }

  private flowStats(f: MintFeat, slot: number, win: number): { buy: number; sell: number; buyers: number } {
    let buy = 0;
    let sell = 0;
    const buyers = new Set<string>();
    for (const t of f.flow) {
      if (t.slot < slot - win) continue;
      if (t.buy) { buy += t.q; buyers.add(t.user); } else { sell += -t.q; }
    }
    return { buy, sell, buyers: buyers.size };
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const touched: string[] = [];
    const seenTouched = new Set<string>();

    for (const e of batch.events) {
      const f = this.feat(e.mint);
      if (!seenTouched.has(e.mint)) { seenTouched.add(e.mint); touched.push(e.mint); }
      if (e.event === 'CreateEvent') {
        f.createdSlot = e.slot;
        f.creator = e.creator;
        const vt = Number(e.virtual_token_reserves);
        f.px = vt > 0 ? Number(e.virtual_quote_reserves) / LAMPORTS / vt : 0;
        f.peakPx = f.px;
        f.rq = 0;
      } else if (e.event === 'TradeEvent') {
        const vt = Number(e.virtual_token_reserves);
        f.px = vt > 0 ? Number(e.virtual_quote_reserves) / LAMPORTS / vt : f.px;
        f.rq = Number(e.real_quote_reserves) / LAMPORTS;
        f.trades += 1;
        if (f.px > f.peakPx) f.peakPx = f.px;
        else if (f.peakPx > 0 && f.px <= R.dipLevel * f.peakPx) f.hadDip = true;
        const q = Number(e.quote_amount) / LAMPORTS;
        if (e.user === f.creator) {
          if (e.is_buy) f.creatorBuy += q;
          else { f.creatorSold = true; f.lastCreatorSell = e.slot; }
        }
        f.flow.push({ slot: e.slot, q: e.is_buy ? q : -q, user: e.user, buy: e.is_buy });
        while (f.flow.length > 0 && f.flow[0]!.slot < slot - 400) f.flow.shift();
      } else {
        f.complete = true;
      }
    }

    for (const fill of batch.fills) {
      const f = this.feat(fill.mint);
      const meta = this.metas.get(fill.mint);
      if (fill.status !== 'filled') continue;
      const fee = Number(fill.fee_lamports) / LAMPORTS;
      const quote = Number(fill.quote_lamports) / LAMPORTS;
      const tokens = Number(fill.token_amount);
      if (fill.side === 'buy') {
        f.qOff += quote - fee;
        f.tOff += tokens;
        if (meta) {
          meta.spent += quote;
          meta.roundSpent += quote;
          if (meta.sleeve === 'R') this.enteredR.add(fill.mint);
          if (meta.sleeve === 'P') this.enteredGP.add(fill.mint);
        }
      } else {
        f.qOff -= quote + fee;
        f.tOff -= tokens;
        const holding = state.positions.get(fill.mint);
        if (meta && (!holding || holding.token_amount <= 0n)) {
          if (meta.roundSpent >= 0.01) this.counted.add(fill.mint);
          this.metas.delete(fill.mint);
        }
      }
    }

    for (const [mint, meta] of [...this.metas]) {
      const holding = state.positions.get(mint);
      const pend = this.pendingBuySol(state, mint);
      if ((!holding || holding.token_amount <= 0n) && pend <= 0 && meta.spent <= 0) this.metas.delete(mint);
    }

    let equity = Number(state.cash) / LAMPORTS;
    for (const mint of state.positions.keys()) equity += this.liquidation(state, mint);
    if (equity > this.peakEquity) this.peakEquity = equity;
    const dd = this.peakEquity > 0 ? (this.peakEquity - equity) / this.peakEquity : 0;
    const sizeMult = dd > DD_HALF ? 0.5 : 1;
    const entriesOpen = dd <= DD_STOP;
    const freeCash = Number(state.freeCashLamports()) / LAMPORTS;

    const orders: OrderInput[] = [];
    const sellAll = (mint: string): boolean => {
      const holding = state.positions.get(mint);
      if (!holding || holding.token_amount <= 0n || this.hasPendingSell(state, mint)) return false;
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10000 });
      return true;
    };
    const sellFrac = (mint: string, frac: number): boolean => {
      const holding = state.positions.get(mint);
      if (!holding || holding.token_amount <= 0n || this.hasPendingSell(state, mint)) return false;
      const amt = (holding.token_amount * BigInt(Math.round(frac * 1000))) / 1000n;
      if (amt <= 0n) return false;
      orders.push({ side: 'sell', mint, token_amount: amt, max_slippage_bps: 10000 });
      return true;
    };

    for (const [mint, meta] of [...this.metas]) {
      const holding = state.positions.get(mint);
      if (!holding || holding.token_amount <= 0n) continue;
      const f = this.feat(mint);
      if (f.rq > meta.peakRq) meta.peakRq = f.rq;
      const eqr = this.markRatio(state, mint);
      if (eqr > meta.peakEqr) meta.peakEqr = eqr;
      const holdSlots = slot - meta.entrySlot;
      if (meta.sleeve === 'P' && f.rq >= R.lo && f.rq <= R.hi && f.hadDip && f.peakPx > 0 && f.px >= R.pkFrac * f.peakPx && !f.creatorSold) {
        meta.sleeve = 'R';
        meta.entryRq = f.rq;
        meta.entrySlot = slot;
        meta.peakRq = f.rq;
        meta.lastAddRq = f.rq;
        this.enteredR.add(mint);
      }
      if (this.hasPendingSell(state, mint)) continue;
      let exitAll = false;
      let partial = 0;
      if (meta.sleeve === 'B') {
        if (eqr >= B.tp || eqr <= B.stop || holdSlots >= B.hold) exitAll = true;
      } else if (meta.sleeve === 'R') {
        if (eqr <= R.stop) exitAll = true;
        else if (f.rq < R.drop * meta.entryRq) exitAll = true;
        else if (meta.peakRq > 0 && f.rq < (1 - R.trail) * meta.peakRq) exitAll = true;
        else if (holdSlots >= R.hold) exitAll = true;
        else if (holdSlots >= R.stall && f.rq < 1.05 * meta.entryRq && eqr < 1.05) exitAll = true;
        else if (meta.tpStage === 1 && eqr >= R.tp2) { partial = R.tp2Frac; meta.tpStage = 2; }
        else if (meta.tpStage === 0 && eqr >= R.tp1) { partial = R.tp1Frac; meta.tpStage = 1; }
        else if (meta.tpStage < 3 && f.rq >= R.bankRq && holdSlots >= R.bankSlots && meta.peakRq >= R.bankRq) { partial = R.bankFrac; meta.tpStage = 3; }
      } else {
        if (eqr <= P.stop) exitAll = true;
        else if (f.rq < P.drop * meta.entryRq && meta.spent > P.probe * 1.5) exitAll = true;
        else if (meta.peakRq > 0 && f.rq < (1 - P.trail) * meta.peakRq && meta.spent > P.probe * 1.5) exitAll = true;
        else if (holdSlots >= P.hold) exitAll = true;
        else if (holdSlots >= P.stall && f.rq < 1.1 * meta.entryRq && eqr < 1.0) exitAll = true;
      }
      if (exitAll) { sellAll(mint); continue; }
      if (partial > 0) { sellFrac(mint, partial); continue; }
      if (!entriesOpen) continue;
      const capBatch = 0.01 * this.shifted(state, mint).rq;
      if (capBatch <= 0.001) continue;
      const pend = this.pendingBuySol(state, mint);
      if (meta.sleeve === 'R') {
        const target = (meta.peakRq >= R.capRq ? R.cap : R.capLow) * sizeMult;
        if (meta.spent + pend < target && eqr >= 0.98 && f.rq >= meta.entryRq && (meta.spent + pend < R.fastBuild || f.rq >= R.addStep * meta.lastAddRq)) {
          const amt = Math.min(capBatch * 0.98, target - meta.spent - pend);
          if (amt >= 0.01) {
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amt * LAMPORTS)), max_slippage_bps: SLIP_BUY });
            meta.lastAddRq = f.rq;
          }
        }
      } else if (meta.sleeve === 'P') {
        const target = P.cap * sizeMult;
        if (meta.spent + pend < target && f.rq >= P.loadRq && eqr >= 1.0 && f.rq >= P.prog * meta.entryRq && f.rq >= P.addStep * meta.lastAddRq) {
          const amt = Math.min(capBatch * 0.98, target - meta.spent - pend);
          if (amt >= 0.01) {
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amt * LAMPORTS)), max_slippage_bps: SLIP_BUY });
            meta.lastAddRq = f.rq;
          }
        }
      }
    }

    if (entriesOpen) {
      interface Cand { prio: number; flow: number; mint: string; sleeve: Sleeve; first: number }
      const cands: Cand[] = [];
      for (const mint of touched) {
        if (this.metas.has(mint)) continue;
        const f = this.feat(mint);
        if (f.complete || f.createdSlot < 0) continue;
        const blockedR = this.enteredR.has(mint) || (this.enteredAny.has(mint) && !this.enteredGP.has(mint));
        const creatorOk = !f.creatorSold || slot - f.lastCreatorSell >= R.creatorRecovery;
        const proof = f.hadDip && f.peakPx > 0 && f.px >= R.pkFrac * f.peakPx;
        if (!blockedR && f.rq >= R.lo && f.rq <= R.hi && slot - f.createdSlot >= R.age && proof && creatorOk && f.creatorBuy <= R.creatorBuyMax) {
          const fs = this.flowStats(f, slot, 150);
          if (fs.buy >= R.flowMin && fs.buyers >= R.buyersMin) {
            cands.push({ prio: 0, flow: fs.buy, mint, sleeve: 'R', first: R.first });
            continue;
          }
        }
        if (!this.enteredAny.has(mint) && f.rq >= P.lo && f.rq <= P.hi && slot - f.createdSlot >= P.age && f.hadDip && !f.creatorSold && f.creatorBuy >= P.cMin && f.creatorBuy <= P.cMax && f.peakPx > 0 && f.px >= 0.88 * f.peakPx) {
          const fs = this.flowStats(f, slot, 150);
          if (fs.buy >= P.flowMin && fs.buyers >= P.buyersMin) {
            cands.push({ prio: 1, flow: fs.buy, mint, sleeve: 'P', first: P.probe });
            continue;
          }
        }
        if (!this.enteredAny.has(mint) && this.counted.size < B.target && f.rq >= 0.5 && f.trades >= 2) {
          cands.push({ prio: 2, flow: f.rq, mint, sleeve: 'B', first: B.ticket });
        }
      }
      cands.sort((a, b) => a.prio - b.prio || b.flow - a.flow);
      const sleeveCount = (s: Sleeve): number => {
        let n = 0;
        for (const m of this.metas.values()) if (m.sleeve === s) n += 1;
        return n;
      };
      let openCount = state.committedPositionCount();
      for (const cand of cands) {
        if (orders.length >= 15) break;
        if (cand.sleeve === 'R' && sleeveCount('R') >= 4) continue;
        if (cand.sleeve === 'P' && sleeveCount('P') >= 2) continue;
        if (cand.sleeve === 'B' && sleeveCount('B') >= 1) continue;
        if (this.counted.size < 24 && openCount >= 4 && cand.sleeve !== 'B') continue;
        if (openCount >= 5) {
          if (cand.sleeve !== 'R') break;
          let victim: string | null = null;
          for (const vs of ['B', 'P'] as Sleeve[]) {
            for (const [vk, vv] of this.metas) {
              if (vv.sleeve === vs && !this.hasPendingSell(state, vk)) {
                const h = state.positions.get(vk);
                if (h && h.token_amount > 0n) { victim = vk; break; }
              }
            }
            if (victim) break;
          }
          if (!victim || !sellAll(victim)) continue;
          openCount -= 1;
        }
        const capBatch = 0.01 * this.shifted(state, cand.mint).rq;
        let amt = Math.min(cand.sleeve === 'B' ? cand.first : cand.first * sizeMult, capBatch * 0.98);
        if (amt < 0.01) {
          if (cand.sleeve === 'B' && capBatch * 0.98 >= 0.01) amt = 0.01;
          else continue;
        }
        if (freeCash < amt + TX_FEE_SOL + 0.05) break;
        const f = this.feat(cand.mint);
        orders.push({ side: 'buy', mint: cand.mint, quote_lamports: BigInt(Math.floor(amt * LAMPORTS)), max_slippage_bps: SLIP_BUY });
        this.metas.set(cand.mint, {
          sleeve: cand.sleeve, entryRq: f.rq, entrySlot: slot + 2, peakRq: f.rq,
          peakEqr: 1, tpStage: 0, spent: 0, roundSpent: 0, lastAddRq: f.rq,
        });
        this.enteredAny.add(cand.mint);
        openCount += 1;
      }
    }

    return orders.slice(0, 16);
  }
}
