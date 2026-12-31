/* Smoke test: run with `npm run smoke`. Exercises the transactions-page
 * parser, the invoice parser, and the matcher against synthetic fixtures
 * shaped like Amazon's markup. */
import { load } from 'cheerio/slim';
import {
  buildNextPageBody,
  describePagingStop,
  fetchAmazonCharges,
  MAX_TRANSACTION_PAGES,
  parseInvoice,
  parseTransactionsPage,
} from '../lib/amazon';
import {
  buildMemo,
  buildRefundMemo,
  buildSplits,
  findOriginalTransaction,
  isDigitalOrder,
  matchCharges,
  matchRefunds,
} from '../lib/matcher';
import type { AmazonCharge, AmazonOrder } from '../lib/amazon';
import type { YnabTransaction } from '../lib/ynab';

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) {
    console.log(`ok   ${name}`);
  } else {
    failures++;
    console.error(`FAIL ${name}`, detail ?? '');
  }
}

// --- parseTransactionsPage ---

const transactionsHtml = `
<html><body>
<form method="post" action="/cpe/yourpayments/transactions">
  <input type="hidden" name="ppw-widgetState" value="STATE_TOKEN_123" />
  <input type="hidden" name="ie" value="UTF-8" />
  <div class="apx-transaction-date-container"><span>June 28, 2026</span></div>
  <div class="apx-transactions-line-item-component-container">
    <div class="a-row"><span class="a-size-base-plus a-text-bold">Prime Visa ****1234</span>
      <span class="a-size-base-plus a-text-bold">-$70.32</span></div>
    <div class="a-row"><a class="a-link-normal" href="/gp/css/summary/edit.html?orderID=113-1111111-1111111">Order #113-1111111-1111111</a></div>
  </div>
  <div class="apx-transactions-line-item-component-container">
    <div class="a-row"><span>Prime Visa ****1234</span><span>-$27.39</span></div>
    <div class="a-row"><a href="#">Order #113-2222222-2222222</a></div>
  </div>
  <div class="apx-transaction-date-container"><span>June 25, 2026</span></div>
  <div class="apx-transactions-line-item-component-container">
    <div class="a-row"><span>Prime Visa ****1234</span><span>$12.50</span></div>
    <div class="a-row"><a href="#">Order #113-3333333-3333333</a></div>
  </div>
  <span class="a-button a-button-span12">
    <input class="a-button-input" type="submit"
      name="ppw-widgetEvent:DefaultNextPageNavigationEvent:{&quot;nextPageKey&quot;:&quot;abc&quot;}" value="" />
  </span>
</form>
</body></html>`;

const $txn = load(transactionsHtml);
const page = parseTransactionsPage($txn);
check('two charges parsed', page.charges.length === 2, page.charges);
check('one credit parsed', page.credits.length === 1, page.credits);
check(
  'credit fields',
  page.credits[0]?.orderId === '113-3333333-3333333' &&
    page.credits[0]?.date === '2026-06-25' &&
    page.credits[0]?.amount === 12.5,
  page.credits[0],
);
check(
  'charge fields',
  page.charges[0]?.orderId === '113-1111111-1111111' &&
    page.charges[0]?.date === '2026-06-28' &&
    page.charges[0]?.amount === 70.32,
  page.charges[0],
);
check(
  'payment method',
  page.charges[0]?.paymentMethod.includes('1234'),
  page.charges[0]?.paymentMethod,
);
check(
  'date groups apply in order',
  page.charges[1]?.date === '2026-06-28',
  page.charges[1],
);

const nextBody = buildNextPageBody($txn);
check('next page body built', nextBody !== null);
check(
  'next page body has widget state and event',
  (nextBody ?? '').includes('ppw-widgetState=STATE_TOKEN_123') &&
    (nextBody ?? '').includes('DefaultNextPageNavigationEvent'),
  nextBody,
);

const lastPage$ = load('<html><body><form></form></body></html>');
check('no next page on last page', buildNextPageBody(lastPage$) === null);

// --- fetchAmazonCharges: paging stops ---

/** One transactions page with a single charge on `date`; a next-page form
 * when `next` is set, and no rows at all when `date` is null. */
const pagingFixture = (date: string | null, next: boolean) => `
<html><body><form method="post" action="/cpe/yourpayments/transactions">
  <input type="hidden" name="ppw-widgetState" value="S" />
  ${
    date
      ? `<div class="apx-transaction-date-container"><span>${date}</span></div>
  <div class="apx-transactions-line-item-component-container">
    <span>Visa ****1234</span><span>-$10.00</span><a href="#">Order #113-1111111-1111111</a>
  </div>`
      : ''
  }
  ${next ? '<input type="submit" name="ppw-widgetEvent:DefaultNextPageNavigationEvent:{}" value="" />' : ''}
</form></body></html>`;

/** Serve `pages` in order from a stubbed fetch, repeating the last one. */
async function scanPages(pages: string[], limit = 50) {
  const realFetch = globalThis.fetch;
  let served = 0;
  globalThis.fetch = async () =>
    new Response(pages[Math.min(served++, pages.length - 1)], { status: 200 });
  try {
    return await fetchAmazonCharges({ sinceDate: '2026-06-01', limit });
  } finally {
    globalThis.fetch = realFetch;
  }
}

const noNext = await scanPages([
  pagingFixture('June 28, 2026', true),
  pagingFixture('June 20, 2026', false),
]);
check(
  'no next page before sinceDate is reported on that page',
  noNext.stop.reason === 'no-next-page' && noNext.stop.page === 2,
  noNext.stop,
);
check(
  'no next page captures that page html',
  noNext.captures.length === 1 &&
    noNext.captures[0].orderId === '(transactions page 2)' &&
    noNext.captures[0].html.includes('June 20, 2026'),
  noNext.captures,
);
check('charges before the stop are kept', noNext.charges.length === 2, noNext.charges);
check(
  'no next page is a warning',
  !describePagingStop(noNext.stop).complete &&
    describePagingStop(noNext.stop).text.startsWith(
      'Stopped: no next page found on page 2',
    ),
  describePagingStop(noNext.stop),
);

const reached = await scanPages([
  pagingFixture('June 28, 2026', true),
  pagingFixture('May 20, 2026', true),
]);
check(
  'reaching sinceDate is complete and captures nothing',
  reached.stop.reason === 'reached-since-date' &&
    reached.stop.page === 2 &&
    reached.captures.length === 0 &&
    describePagingStop(reached.stop).complete,
  reached,
);
check('charges older than sinceDate are dropped', reached.charges.length === 1);

const limited = await scanPages([pagingFixture('June 28, 2026', true)], 1);
check(
  'order limit is a warning',
  limited.stop.reason === 'order-limit' &&
    limited.stop.page === 1 &&
    !describePagingStop(limited.stop).complete,
  limited.stop,
);

const emptyLater = await scanPages([
  pagingFixture('June 28, 2026', true),
  pagingFixture(null, true),
]);
check(
  'a later empty page stops paging and is captured',
  emptyLater.stop.reason === 'empty-page' &&
    emptyLater.stop.page === 2 &&
    emptyLater.captures[0]?.orderId === '(transactions page 2)',
  emptyLater,
);

const capped = await scanPages([pagingFixture('June 28, 2026', true)], 1000);
check(
  'page cap is a warning',
  capped.stop.reason === 'page-cap' &&
    capped.stop.page === MAX_TRANSACTION_PAGES &&
    capped.captures.length === 0 &&
    !describePagingStop(capped.stop).complete,
  capped.stop,
);

// --- redesigned Transactions page: __NEXT_DATA__ + cursor pagination (Issue #10) ---

const redesignedPage1Html = `
<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
  props: {
    pageProps: {
      token: 'upx-jwt-token',
      slateToken: 'slate-token-xyz',
      request: {
        applicationInstanceTraceId: 'trace-abc',
        locale: 'en_US',
      },
      state: {
        transactionResponseState: {
          hasMore: true,
          lastEvaluatedPageKey: 'cursor-page-2',
          visibleTransactionResponse: {
            transactionList: [
              {
                formattedAmount: '-$48.34',
                formattedDate: 'June 28, 2026',
                orderData: [{ orderDisplayString: 'Order #114-3379548-8413005' }],
                statusInfo: { amountDetailsStatusType: 'Charge' },
                paymentMethodDisplayStringData: {
                  paymentMethodName: 'Prime Visa •••• 5180',
                },
              },
              {
                formattedAmount: '-$12.00',
                formattedDate: 'June 27, 2026',
                orderData: [], // missing orderId -> recorded in skipped
                statusInfo: { amountDetailsStatusType: 'Charge' },
              },
            ],
          },
        },
      },
    },
  },
})}</script></body></html>`;

const redesignedPage2Json = JSON.stringify({
  type: 'GetTransactions',
  responseCode: 'success',
  displayResponse: {
    lastEvaluatedKey: 'cursor-page-3',
    transactionsList: [
      {
        formattedAmount: '+$15.00',
        formattedDate: 'June 20, 2026',
        orderData: [{ orderDisplayString: 'Order #114-4444444-4444444' }],
        statusInfo: { amountDetailsStatusType: 'Refund' },
        paymentMethodDisplayStringData: {
          paymentMethodName: 'Prime Visa',
          paymentMethodNumber: { lastDigits: '5180' },
        },
      },
    ],
  },
});

const redesignedPage3Json = JSON.stringify({
  type: 'GetTransactions',
  responseCode: 'success',
  displayResponse: {
    lastEvaluatedKey: null,
    transactionsList: [
      {
        formattedAmount: '-$9.99',
        formattedDate: 'May 15, 2026',
        orderData: [{ orderDisplayString: 'Order #114-5555555-5555555' }],
        statusInfo: { amountDetailsStatusType: 'Charge' },
      },
    ],
  },
});

{
  const realFetch = globalThis.fetch;
  const requests: { url: string; body?: string; headers?: Record<string, string> }[] = [];
  const responses = [redesignedPage1Html, redesignedPage2Json, redesignedPage3Json];
  let idx = 0;
  globalThis.fetch = async (input, init) => {
    requests.push({
      url: String(input),
      body: typeof init?.body === 'string' ? init.body : undefined,
      headers: init?.headers as Record<string, string> | undefined,
    });
    return new Response(responses[Math.min(idx++, responses.length - 1)], {
      status: 200,
    });
  };
  try {
    const res = await fetchAmazonCharges({ sinceDate: '2026-06-01', limit: 50 });
    check(
      'redesigned page paginates past page 1 via cursor API',
      res.charges.length === 1 &&
        res.charges[0]?.paymentMethod === 'Prime Visa •••• 5180' &&
        res.credits.length === 1 &&
        res.stop.reason === 'reached-since-date' &&
        res.stop.page === 3,
      res,
    );
    check(
      'redesigned cursor POST sends exclusiveStartKey, traceId, and UPX tokens',
      requests[1]?.url.includes('/get-transactions') &&
        (requests[1]?.body ?? '').includes('"exclusiveStartKey":"cursor-page-2"') &&
        (requests[1]?.body ?? '').includes('"applicationInstanceTraceId":"trace-abc"') &&
        requests[1]?.headers?.['x-amzn-upx-token'] === 'upx-jwt-token' &&
        requests[1]?.headers?.['x-upx-slate-token'] === 'slate-token-xyz',
      requests[1],
    );
    check(
      'unparseable transaction row is recorded in skipped',
      res.skipped.length === 1 && res.skipped[0]?.page === 1 && res.skipped[0]?.orderId === null,
      res.skipped,
    );
  } finally {
    globalThis.fetch = realFetch;
  }
}

{
  // Graceful fallback if Amazon rejects the internal JSON cursor endpoint (even 401)
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls === 1) return new Response(redesignedPage1Html, { status: 200 });
    return new Response('{"message":"Unauthorized!"}', { status: 401 });
  };
  try {
    const res = await fetchAmazonCharges({ sinceDate: '2026-06-01', limit: 50 });
    check(
      'redesigned cursor API 401 falls back gracefully and keeps page 1 charges',
      res.charges.length === 1 &&
        res.stop.reason === 'no-next-page' &&
        res.stop.page === 1,
      res,
    );
  } finally {
    globalThis.fetch = realFetch;
  }
}

// --- parseInvoice: legacy print page ---

const invoiceHtml = `
<html><body>
  <b>Order Placed:</b> June 12, 2026<br/>
  <b>Amazon.com order number:</b> 112-1234567-7654321
  <table>
    <tr><td><b>Items Ordered</b></td><td>Price</td></tr>
    <tr><td><i>Echo Dot (5th Gen) Smart Speaker</i><br/>Sold by Amazon.com</td><td>$49.99</td></tr>
    <tr><td><i>Anker USB-C Cable 6ft (2-pack)</i></td><td>$12.99</td></tr>
  </table>
  <table>
    <tr><td>Item(s) Subtotal:</td><td>$62.98</td></tr>
    <tr><td><b>Grand Total:</b></td><td><b>$67.39</b></td></tr>
  </table>
</body></html>`;

const order = parseInvoice(invoiceHtml, '112-1234567-7654321');
check('legacy invoice parses', order !== null);
check('legacy date', order?.date === '2026-06-12', order?.date);
check('legacy total', order?.total === 67.39, order?.total);
check('legacy items', order?.items.length === 2, order?.items);
check(
  'legacy item prices',
  order?.items[0]?.price === 49.99 && order?.items[1]?.price === 12.99,
  order?.items,
);

// --- parseInvoice: modern data-component page (captured July 2026) ---

const modernHtml = `
<html><body>
  <div class="" data-component="orderDateLabel"><span>Order placed</span></div>
  <div class="" data-component="orderDate">
    <span>June 28, 2026 <i class="a-icon a-icon-text-separator" role="presentation"></i></span>
  </div>
  <div class="" data-component="itemTitle">
    <div class="a-row"><a class="a-link-normal" href="/dp/B09XN6MQWP?ref_=x">15 Pack 5 Gallon Mylar Bags with Oxygen Absorbers</a></div>
  </div>
  <div class="" data-component="chargeSummary">
    <div class="a-row od-line-item-row">
      <span class="a-text-bold"><span>Grand Total:</span></span>
      <span class="a-text-bold">
        $28.98
      </span>
    </div>
  </div>
</body></html>`;

const modern = parseInvoice(modernHtml, '113-5256529-7477024');
check('modern invoice parses', modern !== null);
check('modern date', modern?.date === '2026-06-28', modern?.date);
check('modern total', modern?.total === 28.98, modern?.total);
check(
  'modern item',
  modern?.items[0]?.name === '15 Pack 5 Gallon Mylar Bags with Oxygen Absorbers',
  modern?.items,
);

// --- parseInvoice: Fresh / Whole Foods print page (captured November 2026) ---

const freshRow = (asin: string, name: string, cells: string[]) => `
  <div id="${asin}-item-grid-row" class="a-row" role="row">
    <div class="a-column a-span1" role="gridcell"><img alt="${name}"/></div>
    <div class="a-column a-span11" role="presentation">
      <div class="a-column a-span6" role="gridcell">
        <a class="a-link-normal" href="/gp/product/${asin}?ref_=uff_od_product"><span>${name}</span></a>
      </div>
      ${cells.map((c) => `<div class="a-column" role="gridcell">${c}</div>`).join('')}
    </div>
  </div>
  <hr id="${asin}-item-grid-divider"/>`;

const freshHtml = `
<html><body>
  <span>Order #: 114-0000000-0000001</span><br/>
  <span>
    Ordered October 31, 2026 12:27PM
  </span>
  <a href="/gp/product/B000NAV000">Recommended for you</a>
  ${freshRow('B0787Y4X59', 'Bell &amp; Evans Chicken Breast Value Pack', [
    '3',
    '13.10 lb <span>($5.99/lb)</span>',
    '$78.47',
    '',
    'Weight adjusted from est. 11.49 lb',
  ])}
  ${freshRow('B00QKXNH2Y', 'Traditional Lavash 5 Count', ['1', '', '$5.29'])}
  <dl>
    <dt>Item(s) Subtotal:</dt><dd>$83.76</dd>
    <dt>Driver tip:</dt><dd>$7.00</dd>
    <dt><span class="a-text-bold">Grand Total:</span></dt>
    <dd><span class="a-text-bold">
      $90.76
    </span></dd>
  </dl>
</body></html>`;

const fresh = parseInvoice(freshHtml, '114-0000000-0000001');
check('fresh invoice parses', fresh !== null);
check('fresh date', fresh?.date === '2026-10-31', fresh?.date);
check('fresh total includes the tip', fresh?.total === 90.76, fresh?.total);
check(
  'fresh items skip links outside the item grid',
  fresh?.items.map((i) => i.name).join(' | ') ===
    'Bell & Evans Chicken Breast Value Pack | Traditional Lavash 5 Count',
  fresh?.items,
);
check(
  'fresh weighed item takes the line total, not the per-pound price',
  fresh?.items[0]?.price === 78.47 && fresh?.items[1]?.price === 5.29,
  fresh?.items,
);
check(
  'fresh charge without the tip stays memo-only',
  fresh !== null && buildSplits(fresh, 83.76) === null,
);

const garbage = parseInvoice('<html><body><h2>We\'re sorry!</h2></body></html>', 'x');
check('unparseable invoice returns null', garbage === null);

// --- matchCharges ---

const txn = (
  id: string,
  date: string,
  amount: number,
  payee: string,
  memo: string | null = null,
  category: string | null = null,
): YnabTransaction => ({
  id,
  date,
  amount,
  payee_name: payee,
  memo,
  cleared: 'cleared',
  approved: true,
  category_name: category,
});

const charge = (
  orderId: string,
  date: string,
  amount: number,
): AmazonCharge => ({ orderId, date, amount, paymentMethod: 'Visa ****1234' });

const charges = [
  charge('A', '2026-06-12', 67.39),
  charge('B', '2026-06-15', 23.5),
  charge('C', '2026-06-20', 99.99),
  // split shipment: same order, two charges
  charge('D', '2026-06-22', 10.0),
  charge('D', '2026-06-23', 15.0),
];

const txns: YnabTransaction[] = [
  txn('t1', '2026-06-13', -67390, 'Amazon.com'),
  txn('t2', '2026-06-16', -23500, 'AMZN Mktp US'),
  txn('t3', '2026-06-21', -99990, 'Costco'), // wrong payee
  txn('t4', '2026-06-14', -67390, 'Amazon.com', 'already has memo'),
  txn('t5', '2026-06-23', -10000, 'Amazon.com'),
  txn('t6', '2026-06-24', -15000, 'Amazon.com'),
];

const matches = matchCharges(charges, txns);
check('four matches', matches.length === 4, matches.map((m) => m.charge.orderId));
check(
  'A matched to t1',
  matches.some((m) => m.charge.orderId === 'A' && m.txn.id === 't1'),
);
check(
  'C unmatched (payee filter)',
  !matches.some((m) => m.charge.orderId === 'C'),
);
check(
  'split shipment: both D charges matched',
  matches.filter((m) => m.charge.orderId === 'D').length === 2,
);

// one txn never claimed twice
const dupCharges = [charge('X', '2026-06-12', 10), charge('Y', '2026-06-12', 10)];
const oneTxn = [txn('t9', '2026-06-13', -10000, 'Amazon.com')];
check('one-to-one claiming', matchCharges(dupCharges, oneTxn).length === 1);

// closer date wins globally: an earlier +4d charge must not steal a 0d match
const closeTestCharges = [
  charge('111-1111111-0000001', '2026-11-25', 9.62),
  charge('111-8347261-7199466', '2026-11-29', 9.62),
];
const closeTestTxns = [txn('t_nov29', '2026-11-29', -9620, 'Amazon')];
const closeMatches = matchCharges(closeTestCharges, closeTestTxns);
check(
  'same-day charge beats earlier charge within window',
  closeMatches.length === 1 &&
    closeMatches[0].charge.orderId === '111-8347261-7199466',
  closeMatches,
);
check(
  'digital order detector identifies D01 and skips physical',
  isDigitalOrder('D01-7533539-9581062') && !isDigitalOrder('111-8347261-7199466'),
);

const longMemo = buildMemo(
  Array.from({ length: 60 }, (_, i) => `Item number ${i} with a long name`),
  '111-1234567-7654321',
);
check('memo truncated', longMemo.length <= 480, longMemo.length);
check(
  'order id survives truncation',
  longMemo.endsWith(' [111-1234567-7654321]'),
  longMemo.slice(-30),
);
check(
  'short memo has order id',
  buildMemo(['Echo Dot'], '111-0000000-0000000') ===
    'Echo Dot [111-0000000-0000000]',
);

// --- refunds ---

const refundOrder: AmazonOrder = {
  id: '111-5555555-5555555',
  date: '2026-06-10',
  total: 67.39,
  items: [
    { name: 'Echo Dot (5th Gen) Smart Speaker', price: 49.99 },
    { name: 'Anker USB-C Cable 6ft (2-pack)', price: 12.99 },
  ],
};

const refundTxns = [
  txn('r1', '2026-06-26', 53740, 'Amazon.com'),
  txn('r2', '2026-06-26', -53740, 'Amazon.com'), // outflow, must not match
];
const refundMatches = matchRefunds(
  [
    { orderId: refundOrder.id, date: '2026-06-25', amount: 53.74, paymentMethod: '' },
  ],
  refundTxns,
);
check(
  'refund matched to inflow',
  refundMatches.length === 1 && refundMatches[0].txn.id === 'r1',
  refundMatches,
);

const fullRefund = buildRefundMemo(refundOrder, 67.39, 'Electronics');
check(
  'full refund memo lists items and category',
  fullRefund ===
    'Refund: Echo Dot (5th Gen) Smart Speaker, Anker USB-C Cable 6ft (2-pack) → was: Electronics [111-5555555-5555555]',
  fullRefund,
);

const itemRefund = buildRefundMemo(refundOrder, 53.74, null);
check(
  'partial refund names the single price-matched item',
  itemRefund === 'Refund: Echo Dot (5th Gen) Smart Speaker [111-5555555-5555555]',
  itemRefund,
);

const ambiguousRefund = buildRefundMemo(refundOrder, 30.0, null);
check(
  'ambiguous partial refund falls back to item list',
  ambiguousRefund.startsWith('Partial refund of $67.39 order:') &&
    ambiguousRefund.includes('Echo Dot'),
  ambiguousRefund,
);

const longOrder: AmazonOrder = {
  ...refundOrder,
  items: Array.from({ length: 12 }, (_, n) => ({
    name: `Long item name number ${n} with plenty of descriptive words in it`,
    price: 5,
  })),
};
const longRefund = buildRefundMemo(longOrder, 30.0, 'Groceries');
check(
  'truncated refund memo keeps the category tail and order ID',
  longRefund.length <= 480 &&
    longRefund.includes('…') &&
    longRefund.endsWith(' → was: Groceries [111-5555555-5555555]'),
  longRefund,
);

// --- findOriginalTransaction ---

const originalTxns = [
  txn('o1', '2026-06-11', -67390, 'Amazon.com', 'stuff [111-5555555-5555555]', 'Electronics'),
  txn('o2', '2026-06-11', -67390, 'Amazon.com', null, 'Household'),
];
check(
  'original found by order id in memo',
  findOriginalTransaction(refundOrder, originalTxns)?.id === 'o1',
);
check(
  'original found by amount when no memo has the order id',
  findOriginalTransaction(refundOrder, [originalTxns[1]])?.id === 'o2',
);
check(
  'no original when nothing matches',
  findOriginalTransaction(refundOrder, [
    txn('o3', '2026-06-11', -10000, 'Amazon.com'),
  ]) === null,
);

const otherOrder = txn(
  'other', refundOrder.date, -67390, 'Amazon.com',
  buildMemo(['Paper'], '111-0000000-0000000'), 'Office',
);
check(
  'refund does not inherit the category of an explicitly different order',
  findOriginalTransaction(refundOrder, [otherOrder]) === null,
);
check(
  'skip a closer charge tagged with a different order ID',
  findOriginalTransaction(refundOrder, [otherOrder, originalTxns[1]])?.id === 'o2',
);
check(
  'an ordinary memo still allows an amount match',
  findOriginalTransaction(refundOrder, [{ ...otherOrder, memo: 'Paper [office]' }])?.id === 'other',
);
check(
  'a different digital order ID also excludes the charge',
  findOriginalTransaction(refundOrder, [{ ...otherOrder, memo: 'Book [D01-0000000-0000000]' }]) === null,
);

// --- buildSplits ---

const splits = buildSplits(refundOrder, 67.39);
check(
  'splits: item amounts plus tax remainder',
  splits?.length === 3 &&
    splits[0].amount === -49990 &&
    splits[1].amount === -12990 &&
    splits[2].amount === -4410 &&
    splits[2].memo === 'Tax & shipping',
  splits,
);
check(
  'splits sum to the charge',
  splits?.reduce((s, x) => s + x.amount, 0) === -67390,
);
check('no splits for single item', buildSplits({ ...refundOrder, items: [refundOrder.items[0]] }, 67.39) === null);
check('no splits when charge is not the order total', buildSplits(refundOrder, 49.99) === null);
check(
  'no splits when a price is missing',
  buildSplits(
    { ...refundOrder, items: [refundOrder.items[0], { name: 'X mystery item', price: null }] },
    67.39,
  ) === null,
);

if (failures) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log('\nAll smoke tests passed.');
