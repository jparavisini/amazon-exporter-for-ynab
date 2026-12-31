import { load, type CheerioAPI } from 'cheerio/slim';

const TRANSACTIONS_URL = 'https://www.amazon.com/cpe/yourpayments/transactions';
const REDESIGNED_TRANSACTIONS_API =
  'https://www.amazon.com/payments-portal/data/iris/live/v1/data/manage/get-transactions';
const ORDER_DETAILS_URL = 'https://www.amazon.com/gp/css/summary/print.html';
const FETCH_TIMEOUT_MS = 10_000;
const DETAIL_CONCURRENCY = 4;
export const MAX_TRANSACTION_PAGES = 50;

export const AMAZON_ORIGINS = [
  'https://www.amazon.com/*',
  'https://amazon.com/*',
];
export const AMAZON_LOGIN_URL = 'https://www.amazon.com/orders';

export class AmazonSessionError extends Error {}

/** A card charge from the Your Payments → Transactions page. One order can
 * produce several charges (split shipments); amounts are what actually hit
 * the card. */
export interface AmazonCharge {
  orderId: string;
  /** ISO date (YYYY-MM-DD) the charge posted */
  date: string;
  /** Dollars, positive = money out */
  amount: number;
  paymentMethod: string;
}

export interface AmazonItem {
  name: string;
  /** Item price in dollars when the invoice shows one */
  price: number | null;
}

export interface AmazonOrder {
  id: string;
  date: string;
  total: number;
  items: AmazonItem[];
}

export interface ScanCounts {
  /** Card charges found on the transactions page */
  charges: number;
  /** Refund credits found on the transactions page */
  credits: number;
  /** Matched charges dropped because the order is digital */
  digitalSkipped: number;
  /** Matched charges dropped because the invoice could not be parsed */
  invoicesUnparsed: number;
}

/** Raw evidence of a page that could not be parsed, for debugging. */
export interface DebugCapture {
  orderId: string;
  requestedUrl: string;
  finalUrl: string;
  status: number;
  html: string;
}

/** A transaction row seen on Amazon's Transactions page that lacked a required
 * field (date, amount, or order ID), recorded in scanDebug for diagnosis. */
export interface SkippedTransactionRow {
  page?: number;
  date: string | null;
  amount: string | null;
  orderId: string | null;
  sample: string;
}

interface FetchedPage {
  text: string;
  finalUrl: string;
  status: number;
}

async function fetchPage(url: string, init?: RequestInit): Promise<FetchedPage> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      ...init,
      credentials: 'include',
      signal: controller.signal,
    });
    if (res.status === 401 || res.status === 403) {
      throw new AmazonSessionError('Amazon session expired');
    }
    if (res.status !== 200) {
      throw new Error(`Amazon returned status ${res.status}`);
    }
    return { text: await res.text(), finalUrl: res.url, status: res.status };
  } finally {
    clearTimeout(timer);
  }
}

function validateSession($: CheerioAPI): void {
  if ($('h1:contains("Sign in")').length > 0) {
    throw new AmazonSessionError('Sign in to Amazon required');
  }
}

const LONG_DATE_PATTERN = /([A-Za-z]+ \d{1,2}, \d{4})/;

function toIsoDate(longDate: string): string | null {
  const parsed = new Date(`${longDate} 12:00:00 UTC`);
  return isNaN(parsed.getTime()) ? null : parsed.toISOString().slice(0, 10);
}

// --- Transactions page ---

export interface ParsedTransactionsPage {
  charges: AmazonCharge[];
  credits: AmazonCharge[];
  skipped: SkippedTransactionRow[];
  /** Cursor for Amazon's redesigned Transactions API, present when another page exists */
  nextCursor: string | null;
  /** Trace ID embedded in __NEXT_DATA__ when present */
  traceId: string | null;
  /** UPX auth tokens and locale embedded in __NEXT_DATA__ for cursor API calls */
  upxToken: string | null;
  slateToken: string | null;
  locale: string | null;
}

/** Amazon serves two Transactions pages, chosen per account. The classic one
 * renders rows as markup and pages via a widget form; the redesigned one embeds
 * page 1 in __NEXT_DATA__ and pages via the get-transactions JSON endpoint. */
export function parseTransactionsPage($: CheerioAPI): ParsedTransactionsPage {
  return $('.apx-transactions-line-item-component-container').length > 0
    ? parseTransactionsMarkup($)
    : parseTransactionsNextData($('script#__NEXT_DATA__').first().text() || '{}');
}

interface TransactionJson {
  formattedAmount?: string;
  formattedDate?: string;
  orderData?: { orderDisplayString?: string; orderDetailsUrl?: string }[];
  statusInfo?: { amountDetailsStatusType?: string };
  paymentMethodDisplayStringData?: {
    paymentMethodName?: string;
    paymentMethodNumber?: { lastDigits?: string };
  };
}

function parseTransactionJsonList(list: TransactionJson[]): {
  charges: AmazonCharge[];
  credits: AmazonCharge[];
  skipped: SkippedTransactionRow[];
} {
  const charges: AmazonCharge[] = [];
  const credits: AmazonCharge[] = [];
  const skipped: SkippedTransactionRow[] = [];
  for (const t of list) {
    const amount = t.formattedAmount?.match(/\$([\d,]+\.\d{2})/)?.[1] ?? null;
    const dateText = t.formattedDate?.match(LONG_DATE_PATTERN)?.[1];
    const date = dateText ? toIsoDate(dateText) : null;
    const firstOrder = t.orderData?.[0];
    const orderId =
      firstOrder?.orderDisplayString?.match(
        /((?:D\d{2}|\d{3})-\d{7}-\d{7})/,
      )?.[1] ??
      firstOrder?.orderDetailsUrl?.match(
        /orderID=((?:D\d{2}|\d{3})-\d{7}-\d{7})/i,
      )?.[1] ??
      null;
    if (!amount || !date || !orderId) {
      skipped.push({
        date,
        amount: t.formattedAmount ?? null,
        orderId,
        sample: JSON.stringify(t).slice(0, 160),
      });
      continue;
    }
    const card = t.paymentMethodDisplayStringData;
    const digits = card?.paymentMethodNumber?.lastDigits;
    const isRefund =
      t.statusInfo?.amountDetailsStatusType === 'Refund' ||
      (!!t.formattedAmount &&
        !t.formattedAmount.trim().startsWith('-') &&
        t.statusInfo?.amountDetailsStatusType !== 'Charge');
    (isRefund ? credits : charges).push({
      orderId,
      date,
      amount: parseFloat(amount.replace(/,/g, '')),
      paymentMethod: digits
        ? `${card?.paymentMethodName ?? 'Card'} ****${digits}`
        : (card?.paymentMethodName ?? ''),
    });
  }
  return { charges, credits, skipped };
}

function parseTransactionsNextData(nextData: string): ParsedTransactionsPage {
  let root: Record<string, unknown>;
  try {
    root = JSON.parse(nextData);
  } catch {
    return {
      charges: [],
      credits: [],
      skipped: [],
      nextCursor: null,
      traceId: null,
      upxToken: null,
      slateToken: null,
      locale: null,
    };
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const pageProps = (root as any)?.props?.pageProps;
  const txState = pageProps?.state?.transactionResponseState;
  const vtr = txState?.visibleTransactionResponse;
  const list: TransactionJson[] =
    vtr?.transactionList ?? vtr?.transactionsList ?? [];
  const nextCursor: string | null =
    txState?.lastEvaluatedPageKey ??
    vtr?.lastEvaluatedKey ??
    txState?.lastEvaluatedKey ??
    pageProps?.lastEvaluatedKey ??
    null;
  const traceId: string | null =
    pageProps?.request?.applicationInstanceTraceId ??
    txState?.applicationInstanceTraceId ??
    pageProps?.applicationInstanceTraceId ??
    null;
  const upxToken: string | null = pageProps?.token ?? null;
  const slateToken: string | null = pageProps?.slateToken ?? null;
  const locale: string | null = pageProps?.request?.locale ?? null;
  const parsed = parseTransactionJsonList(Array.isArray(list) ? list : []);
  return {
    ...parsed,
    nextCursor: typeof nextCursor === 'string' && nextCursor ? nextCursor : null,
    traceId: typeof traceId === 'string' && traceId ? traceId : null,
    upxToken: typeof upxToken === 'string' && upxToken ? upxToken : null,
    slateToken: typeof slateToken === 'string' && slateToken ? slateToken : null,
    locale: typeof locale === 'string' && locale ? locale : null,
  };
}

/** Parse one page returned by Amazon's redesigned get-transactions JSON API. */
export function parseRedesignedTransactionsResponse(body: string): {
  charges: AmazonCharge[];
  credits: AmazonCharge[];
  skipped: SkippedTransactionRow[];
  nextCursor: string | null;
} {
  let root: Record<string, unknown>;
  try {
    root = JSON.parse(body);
  } catch {
    return { charges: [], credits: [], skipped: [], nextCursor: null };
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const display = (root as any)?.displayResponse;
  const list: TransactionJson[] =
    display?.transactionsList ?? display?.transactionList ?? [];
  const nextCursor: string | null = display?.lastEvaluatedKey ?? null;
  const parsed = parseTransactionJsonList(Array.isArray(list) ? list : []);
  return {
    ...parsed,
    nextCursor: typeof nextCursor === 'string' && nextCursor ? nextCursor : null,
  };
}

function parseTransactionsMarkup($: CheerioAPI): ParsedTransactionsPage {
  const charges: AmazonCharge[] = [];
  const credits: AmazonCharge[] = [];
  const skipped: SkippedTransactionRow[] = [];
  let currentDate: string | null = null;

  $(
    '.apx-transaction-date-container, .apx-transactions-line-item-component-container',
  ).each((_, el) => {
    const $el = $(el);
    if ($el.hasClass('apx-transaction-date-container')) {
      const m = $el.text().match(LONG_DATE_PATTERN);
      if (m) currentDate = toIsoDate(m[1]) ?? currentDate;
      return;
    }

    const text = $el.text().replace(/\s+/g, ' ').trim();
    const amountMatch = text.match(/(-?)\s*\$([\d,]+\.\d{2})/);
    // Amazon order IDs are 3-7-7 digit groups ("D01-…" for digital orders).
    const orderId =
      text.match(/Order\s+#\s*((?:D\d{2}|\d{3})-\d{7}-\d{7})/i)?.[1] ??
      $el
        .find('a[href*="orderID="]')
        .attr('href')
        ?.match(/orderID=((?:D\d{2}|\d{3})-\d{7}-\d{7})/)?.[1] ??
      null;
    if (!currentDate || !amountMatch || !orderId) {
      skipped.push({
        date: currentDate,
        amount: amountMatch ? `${amountMatch[1]}$${amountMatch[2]}` : null,
        orderId,
        sample: text.slice(0, 160),
      });
      return;
    }
    (amountMatch[1] === '-' ? charges : credits).push({
      orderId,
      date: currentDate,
      amount: parseFloat(amountMatch[2].replace(/,/g, '')),
      paymentMethod:
        text.match(/([A-Za-z][A-Za-z ]*(?:[*•]{3,4}\s?|ending in )\d{4})/)?.[1] ?? '',
    });
  });

  return {
    charges,
    credits,
    skipped,
    nextCursor: null,
    traceId: null,
    upxToken: null,
    slateToken: null,
    locale: null,
  };
}

/** Serialize the widget form that drives the transaction page's "Next page"
 * button into a POST body. Returns null on the last page. */
export function buildNextPageBody($: CheerioAPI): string | null {
  const eventInput = $(
    'input[name^="ppw-widgetEvent:DefaultNextPageNavigationEvent"]',
  ).first();
  if (eventInput.length === 0) return null;
  const form = eventInput.closest('form');
  if (form.length === 0) return null;

  const params = new URLSearchParams();
  form.find('input[type="hidden"]').each((_, el) => {
    const name = $(el).attr('name');
    if (name) params.append(name, $(el).attr('value') ?? '');
  });
  params.append(eventInput.attr('name')!, eventInput.attr('value') ?? '');
  return params.toString();
}

export interface FetchChargesOptions {
  /** Stop paginating once charges are older than this ISO date */
  sinceDate: string;
  /** Only keep charges on or before this ISO date */
  untilDate?: string;
  limit: number;
  onProgress?: (message: string) => void;
}

/** Why paging through the transactions page stopped, and on which page. Only
 * `reached-since-date` means the whole window was read; every other stop can
 * leave older charges unscanned. */
export interface PagingStop {
  reason:
    | 'reached-since-date'
    | 'order-limit'
    | 'no-next-page'
    | 'empty-page'
    | 'page-cap';
  page: number;
  sinceDate: string;
}

/** Popup text for a paging stop; `complete` is false when charges older than
 * the last page read may have been missed. */
export function describePagingStop({ reason, page, sinceDate }: PagingStop): {
  text: string;
  complete: boolean;
} {
  const pages = `${page} page${page === 1 ? '' : 's'}`;
  switch (reason) {
    case 'reached-since-date':
      return { text: `Read back to ${sinceDate} (${pages}).`, complete: true };
    case 'order-limit':
      return {
        text: `Stopped: hit the Max orders limit on page ${page}, before reaching ${sinceDate}. Raise Max orders to scan further back.`,
        complete: false,
      };
    case 'no-next-page':
      return {
        text: `Stopped: no next page found on page ${page}, before reaching ${sinceDate}. Export the scan debug data; it includes that page.`,
        complete: false,
      };
    case 'empty-page':
      return {
        text: `Stopped: page ${page} had no transactions, before reaching ${sinceDate}. Export the scan debug data; it includes that page.`,
        complete: false,
      };
    case 'page-cap':
      return {
        text: `Stopped: read the ${MAX_TRANSACTION_PAGES}-page cap before reaching ${sinceDate}.`,
        complete: false,
      };
  }
}

export async function fetchAmazonCharges({
  sinceDate,
  untilDate,
  limit,
  onProgress,
}: FetchChargesOptions): Promise<{
  charges: AmazonCharge[];
  credits: AmazonCharge[];
  skipped: SkippedTransactionRow[];
  captures: DebugCapture[];
  stop: PagingStop;
}> {
  const all: AmazonCharge[] = [];
  const allCredits: AmazonCharge[] = [];
  const allSkipped: SkippedTransactionRow[] = [];
  const captures: DebugCapture[] = [];
  let postBody: string | null = null;
  let apiCursor: string | null = null;
  let upxToken: string | null = null;
  let slateToken: string | null = null;
  let locale = 'en_US';
  let traceId: string =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : 'amazon-exporter';
  let stop: PagingStop = {
    reason: 'page-cap',
    page: MAX_TRANSACTION_PAGES,
    sinceDate,
  };
  // Keep the markup/JSON of a page paging could not get past, for the debug export.
  const capture = (
    fetched: FetchedPage,
    page: number,
    requestedUrl = TRANSACTIONS_URL,
  ) =>
    captures.push({
      orderId: `(transactions page ${page})`,
      requestedUrl,
      finalUrl: fetched.finalUrl,
      status: fetched.status,
      html: fetched.text.slice(0, 500_000),
    });

  for (let page = 1; page <= MAX_TRANSACTION_PAGES; page++) {
    onProgress?.(`Fetching Amazon transactions page ${page}…`);

    if (apiCursor !== null) {
      let fetched: FetchedPage;
      try {
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        };
        if (upxToken) headers['x-amzn-upx-token'] = upxToken;
        if (slateToken) headers['x-upx-slate-token'] = slateToken;
        fetched = await fetchPage(REDESIGNED_TRANSACTIONS_API, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            type: 'GetTransactions',
            widgetName: 'ViewTransactions',
            locale,
            applicationInstanceTraceId: traceId,
            requestTraceId:
              typeof crypto !== 'undefined' && 'randomUUID' in crypto
                ? crypto.randomUUID()
                : `${traceId}-${page}`,
            surfaceInfo: {
              surfaceType: 'desktop',
              clientApplicationType: 'browser',
              surfaceFeatures: [],
            },
            transactionsViewRequest: {
              filtersControls: { includeFilters: true },
            },
            exclusiveStartKey: apiCursor,
          }),
        });
      } catch {
        // Page 1 already verified the Amazon login session; if the internal
        // cursor endpoint rejects or changes (including 401/403), keep what we
        // already read instead of aborting the whole scan.
        stop = { reason: 'no-next-page', page: page - 1, sinceDate };
        break;
      }

      const parsed = parseRedesignedTransactionsResponse(fetched.text);
      for (const s of parsed.skipped) allSkipped.push({ ...s, page });
      if (parsed.charges.length === 0 && parsed.credits.length === 0) {
        capture(fetched, page, REDESIGNED_TRANSACTIONS_API);
        stop = { reason: 'empty-page', page, sinceDate };
        break;
      }
      all.push(...parsed.charges);
      allCredits.push(...parsed.credits);

      const pastCutoff = [...parsed.charges, ...parsed.credits].some(
        (c) => c.date < sinceDate,
      );
      if (pastCutoff) {
        stop = { reason: 'reached-since-date', page, sinceDate };
        break;
      }
      if (all.length >= limit) {
        stop = { reason: 'order-limit', page, sinceDate };
        break;
      }
      apiCursor = parsed.nextCursor;
      if (!apiCursor) {
        capture(fetched, page, REDESIGNED_TRANSACTIONS_API);
        stop = { reason: 'no-next-page', page, sinceDate };
        break;
      }
      continue;
    }

    const fetched = await fetchPage(
      TRANSACTIONS_URL,
      postBody === null
        ? undefined
        : {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: postBody,
          },
    );
    const $ = load(fetched.text);
    validateSession($);

    const parsed = parseTransactionsPage($);
    for (const s of parsed.skipped) allSkipped.push({ ...s, page });
    if (parsed.charges.length === 0 && parsed.credits.length === 0) {
      capture(fetched, page);
      stop = { reason: 'empty-page', page, sinceDate };
      break;
    }
    all.push(...parsed.charges);
    allCredits.push(...parsed.credits);

    const pastCutoff = [...parsed.charges, ...parsed.credits].some(
      (c) => c.date < sinceDate,
    );
    if (pastCutoff) {
      stop = { reason: 'reached-since-date', page, sinceDate };
      break;
    }
    if (all.length >= limit) {
      stop = { reason: 'order-limit', page, sinceDate };
      break;
    }
    postBody = buildNextPageBody($);
    if (postBody) continue;
    if (parsed.nextCursor) {
      apiCursor = parsed.nextCursor;
      if (parsed.traceId) traceId = parsed.traceId;
      if (parsed.upxToken) upxToken = parsed.upxToken;
      if (parsed.slateToken) slateToken = parsed.slateToken;
      if (parsed.locale) locale = parsed.locale;
      continue;
    }
    capture(fetched, page);
    stop = { reason: 'no-next-page', page, sinceDate };
    break;
  }

  const inWindow = (c: AmazonCharge) =>
    c.date >= sinceDate && (!untilDate || c.date <= untilDate);
  const charges = all.filter(inWindow).slice(0, limit);
  const credits = allCredits.filter(inWindow);
  return { charges, credits, skipped: allSkipped, captures, stop };
}

// --- Order invoice (item names for the memo) ---

/** Parse the invoice / Order Details page into a structured order. Handles
 * the modern data-component page, the Fresh / Whole Foods print page, and the
 * legacy print invoice. Returns null when any required field can't be
 * confidently extracted. */
export function parseInvoice(html: string, orderId: string): AmazonOrder | null {
  const $ = load(html);
  const text = $('body').text().replace(/\s+/g, ' ');

  let dateText = $('[data-component="orderDate"]')
    .first()
    .text()
    .match(LONG_DATE_PATTERN)?.[1];
  if (!dateText) {
    dateText = text.match(
      new RegExp(`Order(?:ed| [Pp]laced:?)\\s*${LONG_DATE_PATTERN.source}`),
    )?.[1];
  }
  if (!dateText) return null;
  const date = toIsoDate(dateText);
  if (!date) return null;

  const totalMatch = text.match(/Grand Total:\s*\$([\d,]+\.\d{2})/);
  if (!totalMatch) return null;
  const total = parseFloat(totalMatch[1].replace(/,/g, ''));
  if (!Number.isFinite(total) || total < 0) return null;

  const items: AmazonItem[] = [];
  const seen = new Set<string>();
  const pushItem = (raw: string, price: number | null = null) => {
    const name = raw.replace(/\s+/g, ' ').trim();
    if (name.length > 2 && !seen.has(name)) {
      seen.add(name);
      items.push({ name, price });
    }
  };
  const parsePrice = (raw: string): number | null => {
    const m = raw.match(/\$([\d,]+\.\d{2})/);
    return m ? parseFloat(m[1].replace(/,/g, '')) : null;
  };
  // Modern page: one data-component="itemTitle" per line item; unitPrice
  // components pair up by index when both lists are the same length.
  const titles = $('[data-component="itemTitle"]');
  const prices = $('[data-component="unitPrice"]');
  titles.each((i, el) =>
    pushItem(
      $(el).text(),
      titles.length === prices.length ? parsePrice($(prices[i]).text()) : null,
    ),
  );
  // Fresh / Whole Foods print page: one grid row per item, the product link in
  // one cell and the line total in the last cell holding only a dollar amount.
  // Weighed items add a note cell after the total, and their per-pound price
  // cell holds more than the amount, so neither is mistaken for the total.
  if (items.length === 0) {
    $('[id$="-item-grid-row"]').each((_, el) => {
      const $row = $(el);
      const lineTotal = $row
        .find('[role="gridcell"]')
        .map((_, cell) => $(cell).text().trim())
        .get()
        .filter((t) => /^\$[\d,]+\.\d{2}$/.test(t))
        .pop();
      pushItem(
        $row.find('a[href*="/gp/product/"]').first().text(),
        lineTotal ? parsePrice(lineTotal) : null,
      );
    });
  }
  // Legacy print page: italicized titles in the Items Ordered table, price in
  // the row's last cell.
  if (items.length === 0) {
    $('td i').each((_, el) =>
      pushItem(
        $(el).text(),
        parsePrice($(el).closest('tr').find('td').last().text()),
      ),
    );
  }
  if (items.length === 0) {
    $('a[href*="/gp/product/"], a[href*="/dp/"]').each((_, el) =>
      pushItem($(el).text()),
    );
  }
  if (items.length === 0) return null;

  return { id: orderId, date, total, items };
}

async function fetchInvoice(
  orderId: string,
): Promise<{ order: AmazonOrder | null; capture: DebugCapture | null }> {
  const requestedUrl = `${ORDER_DETAILS_URL}?orderID=${orderId}`;
  const page = await fetchPage(requestedUrl);
  const $ = load(page.text);
  const order =
    $('h2:contains("We\'re sorry!")').length > 0
      ? null
      : parseInvoice(page.text, orderId);
  const capture: DebugCapture | null = order
    ? null
    : {
        orderId,
        requestedUrl,
        finalUrl: page.finalUrl,
        status: page.status,
        html: page.text.slice(0, 500_000),
      };
  return { order, capture };
}

async function mapWithConcurrency<T, R>(
  inputs: T[],
  limit: number,
  fn: (input: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(inputs.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(limit, inputs.length) },
    async () => {
      while (next < inputs.length) {
        const i = next++;
        results[i] = await fn(inputs[i]);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

/** Fetch and parse invoices for the given order IDs. Returns a map of
 * orderId → order (absent when unparseable) plus debug captures for
 * failures. */
export async function fetchOrderDetails(
  orderIds: string[],
  onProgress?: (message: string) => void,
): Promise<{ orders: Map<string, AmazonOrder>; captures: DebugCapture[] }> {
  const unique = [...new Set(orderIds)];
  onProgress?.(`Fetching ${unique.length} order invoices…`);
  const results = await mapWithConcurrency(unique, DETAIL_CONCURRENCY, (id) =>
    fetchInvoice(id).catch(() => ({ order: null, capture: null })),
  );
  const orders = new Map<string, AmazonOrder>();
  const captures: DebugCapture[] = [];
  for (const r of results) {
    if (r.order) orders.set(r.order.id, r.order);
    else if (r.capture) captures.push(r.capture);
  }
  return { orders, captures };
}
