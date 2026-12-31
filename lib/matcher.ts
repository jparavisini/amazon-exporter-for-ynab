import type { AmazonCharge, AmazonOrder } from './amazon';
import {
  dollarsToOutflowMilliunits,
  type YnabSplit,
  type YnabTransaction,
} from './ynab';

const MEMO_MAX_LENGTH = 480;
const AMAZON_PAYEE_PATTERN = /amazon|amzn/i;
/** Max sales tax assumed when attributing a partial refund to one item */
const MAX_TAX_RATE = 0.12;

export interface MatchProposal {
  kind: 'charge' | 'refund';
  orderId: string;
  orderDate: string; // charge/credit date
  orderTotal: number; // charge/credit amount
  items: string[];
  txnId: string;
  txnDate: string;
  txnPayee: string;
  memo: string;
  /** When present, applying also turns the transaction into a split */
  splits?: YnabSplit[];
}

export interface ChargeMatch {
  charge: AmazonCharge;
  txn: YnabTransaction;
}

/** Append `tail` and the order ID and cap at YNAB's memo length. Only the
 * body is truncated when over; the tail and the order ID always survive. */
function withOrderId(body: string, orderId: string, tail = ''): string {
  const suffix = `${tail} [${orderId}]`;
  const max = MEMO_MAX_LENGTH - suffix.length;
  if (body.length > max) {
    body = body.slice(0, max - 1) + '…';
  }
  return body + suffix;
}

export function buildMemo(items: string[], orderId: string): string {
  return withOrderId(items.join(', '), orderId);
}

/** Memo for a refund credit. Names the returned item when the refund covers
 * the whole order or the amount singles out one item (price plus up to
 * MAX_TAX_RATE tax); otherwise lists the order's items so the category is
 * still recoverable. */
export function buildRefundMemo(
  order: AmazonOrder,
  refundAmount: number,
  originalCategory: string | null,
): string {
  const names = order.items.map((i) => i.name);
  let body: string;
  if (Math.abs(refundAmount - order.total) <= 0.01) {
    body = `Refund: ${names.join(', ')}`;
  } else {
    const priced = order.items.filter(
      (i) =>
        i.price !== null &&
        refundAmount >= i.price - 0.01 &&
        refundAmount <= i.price * (1 + MAX_TAX_RATE) + 0.02,
    );
    body =
      priced.length === 1
        ? `Refund: ${priced[0].name}`
        : `Partial refund of $${order.total.toFixed(2)} order: ${names.join(', ')}`;
  }
  // The category tail is what the nightly review reads, so truncation never cuts it.
  return withOrderId(body, order.id, originalCategory ? ` → was: ${originalCategory}` : '');
}

/** Per-item splits for a charge, plus a tax/shipping remainder. Only when the
 * charge covers the whole order and every item has a parsed price; returns
 * null otherwise (split shipments and unpriced invoices stay memo-only). */
export function buildSplits(
  order: AmazonOrder,
  chargeAmount: number,
): YnabSplit[] | null {
  if (order.items.length < 2) return null;
  if (Math.abs(chargeAmount - order.total) > 0.01) return null;
  if (order.items.some((i) => i.price === null)) return null;

  const splits: YnabSplit[] = order.items.map((i) => ({
    amount: dollarsToOutflowMilliunits(i.price!),
    memo: i.name.length > MEMO_MAX_LENGTH ? i.name.slice(0, MEMO_MAX_LENGTH) : i.name,
  }));
  const remainder =
    dollarsToOutflowMilliunits(chargeAmount) -
    splits.reduce((sum, s) => sum + s.amount, 0);
  if (remainder > 0) return null; // item prices exceed the charge: discount/promo, don't guess
  if (remainder < 0) splits.push({ amount: remainder, memo: 'Tax & shipping' });
  return splits;
}

function daysBetween(a: string, b: string): number {
  return (new Date(b).getTime() - new Date(a).getTime()) / 86_400_000;
}

export function isDigitalOrder(orderId: string): boolean {
  return /^D\d{2}-/i.test(orderId);
}

/**
 * One-to-one matching of Amazon amounts to YNAB transactions by exact amount
 * within a date window. Transactions that already have a memo are left
 * alone. Pairs are selected globally by smallest date distance so an earlier
 * charge cannot steal a same-day match from a later one. `sign` selects
 * outflows (-1, charges) or inflows (1, refunds).
 */
function matchByAmount(
  entries: AmazonCharge[],
  transactions: YnabTransaction[],
  maxDaysAfter: number,
  sign: -1 | 1,
): ChargeMatch[] {
  const candidates = transactions.filter(
    (t) =>
      Math.sign(t.amount) === sign &&
      AMAZON_PAYEE_PATTERN.test(t.payee_name ?? '') &&
      !t.memo?.trim(),
  );

  interface CandidatePair {
    entryIndex: number;
    entry: AmazonCharge;
    txn: YnabTransaction;
    absDiff: number;
    diff: number;
  }

  const pairs: CandidatePair[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const wantAmount = sign * Math.round(entry.amount * 1000);
    for (const txn of candidates) {
      if (txn.amount !== wantAmount) continue;
      const diff = daysBetween(entry.date, txn.date);
      if (diff >= -1 && diff <= maxDaysAfter) {
        pairs.push({
          entryIndex: i,
          entry,
          txn,
          absDiff: Math.abs(diff),
          diff,
        });
      }
    }
  }

  pairs.sort(
    (a, b) =>
      a.absDiff - b.absDiff ||
      (a.diff >= 0 ? 0 : 1) - (b.diff >= 0 ? 0 : 1) ||
      a.entry.date.localeCompare(b.entry.date) ||
      a.txn.date.localeCompare(b.txn.date),
  );

  const claimedEntries = new Set<number>();
  const claimedTxns = new Set<string>();
  const matches: ChargeMatch[] = [];

  for (const p of pairs) {
    if (claimedEntries.has(p.entryIndex) || claimedTxns.has(p.txn.id)) continue;
    claimedEntries.add(p.entryIndex);
    claimedTxns.add(p.txn.id);
    matches.push({ charge: p.entry, txn: p.txn });
  }

  matches.sort((a, b) => a.charge.date.localeCompare(b.charge.date));
  return matches;
}

export function matchCharges(
  charges: AmazonCharge[],
  transactions: YnabTransaction[],
  maxDaysAfterCharge = 7,
): ChargeMatch[] {
  return matchByAmount(charges, transactions, maxDaysAfterCharge, -1);
}

export function matchRefunds(
  credits: AmazonCharge[],
  transactions: YnabTransaction[],
  maxDaysAfterCredit = 7,
): ChargeMatch[] {
  return matchByAmount(credits, transactions, maxDaysAfterCredit, 1);
}

/** Find the YNAB transaction for the original purchase of an order, to
 * recover its category for a refund memo. Prefers a memo containing the
 * order ID (memos we write include it); falls back to exact order-total
 * amount near the order date. */
export function findOriginalTransaction(
  order: AmazonOrder,
  transactions: YnabTransaction[],
  maxDaysAfterCharge = 7,
): YnabTransaction | null {
  const outflows = transactions.filter((t) => t.amount < 0);
  const byMemo = outflows.find((t) => t.memo?.includes(order.id));
  if (byMemo) return byMemo;

  const wantAmount = dollarsToOutflowMilliunits(order.total);
  const byAmount = outflows
    .filter((t) => {
      if (t.amount !== wantAmount) return false;
      // The exact memo match above failed. A different order tag rules this charge out.
      if (/\[(?:D\d{2}|\d{3})-\d{7}-\d{7}\]\s*$/i.test(t.memo ?? '')) return false;
      if (!AMAZON_PAYEE_PATTERN.test(t.payee_name ?? '')) return false;
      const diff = daysBetween(order.date, t.date);
      return diff >= -1 && diff <= maxDaysAfterCharge;
    })
    .sort(
      (a, b) =>
        Math.abs(daysBetween(order.date, a.date)) -
        Math.abs(daysBetween(order.date, b.date)),
    );
  return byAmount[0] ?? null;
}
