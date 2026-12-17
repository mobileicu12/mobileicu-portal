// Customer management (Shopify customers) + payment ledger via metafield.
import { adminGraphQL, ShopifyError } from "./shopify";
import { segmentsFromTags, tagsForSegments, isSegmentTag, type SegmentKey } from "./segments";
import { completeInvoice, addInvoicePayment } from "./billing";

export type CustomerSummary = {
  id: string;
  name: string;
  company: string;
  email: string;
  phone: string;
  orders: number;
  totalSpent: string;
  segments: SegmentKey[];
  updatedAt: string;
  lastOrderAt: string | null;
};

export type Payment = { date: string; amount: number; method: string; note: string };
export type Ledger = { payments: Payment[]; creditLimit?: number };

export type CustomerDetail = CustomerSummary & {
  firstName: string;
  lastName: string;
  note: string;
  tags: string[];
  tradeCode: string;
  openingBalance: number;
  address: string[];
  ledger: Ledger;
  invoices: {
    id: string;
    name: string;
    status: string;
    total: string;
    createdAt: string;
    invoiceUrl: string | null;
    amountPaid: number;
    balance: number;
    // Individual payments recorded against this bill (partial payments, or a
    // synthetic "paid in full" record for completed invoices). Used to keep the
    // customer's payment history visible after money is applied to bills.
    paymentEntries: Payment[];
  }[];
};

const LEDGER_NS = "portal";
const LEDGER_KEY = "ledger";

export async function createCustomer(input: {
  firstName?: string;
  lastName?: string;
  email?: string;
  phone?: string;
  company?: string;
  note?: string;
  segments?: SegmentKey[];
  address1?: string;
  city?: string;
  zip?: string;
  country?: string; // ISO code e.g. GB
  openingBalance?: number; // old outstanding brought forward
}): Promise<{ id: string }> {
  if (!input.email?.trim() && !input.phone?.trim() && !input.firstName?.trim()) {
    throw new ShopifyError("Provide at least a name, email, or phone.");
  }
  const segs = input.segments?.length ? input.segments : (["shop"] as SegmentKey[]);
  const customerInput: Record<string, unknown> = {
    firstName: input.firstName?.trim() || undefined,
    lastName: input.lastName?.trim() || undefined,
    email: input.email?.trim() || undefined,
    phone: input.phone?.trim() || undefined,
    note: input.note?.trim() || undefined,
    tags: ["portal", ...tagsForSegments(segs)],
  };
  if (input.address1?.trim() || input.city?.trim() || input.zip?.trim()) {
    customerInput.addresses = [{
      address1: input.address1?.trim() || undefined,
      city: input.city?.trim() || undefined,
      zip: input.zip?.trim() || undefined,
      countryCode: input.country?.trim() || undefined,
      firstName: input.firstName?.trim() || undefined,
      lastName: input.lastName?.trim() || undefined,
      company: input.company?.trim() || undefined,
      phone: input.phone?.trim() || undefined,
    }];
  }
  const mfs: { namespace: string; key: string; type: string; value: string }[] = [];
  if (input.company?.trim()) mfs.push({ namespace: LEDGER_NS, key: "company", type: "single_line_text_field", value: input.company.trim() });
  if (input.openingBalance && input.openingBalance > 0) mfs.push({ namespace: LEDGER_NS, key: "opening_balance", type: "number_decimal", value: String(input.openingBalance) });
  if (mfs.length) customerInput.metafields = mfs;

  const data = await adminGraphQL<{
    customerCreate: { customer: { id: string } | null; userErrors: { field: string[]; message: string }[] };
  }>(
    `mutation($input: CustomerInput!) {
      customerCreate(input: $input) { customer { id } userErrors { field message } }
    }`,
    { input: customerInput },
  );
  const errs = data.customerCreate.userErrors;
  if (errs.length) throw new ShopifyError(errs.map((e) => e.message).join("; "));
  if (!data.customerCreate.customer) throw new ShopifyError("Failed to create customer.");
  return { id: data.customerCreate.customer.id };
}

// Edit a customer's core details (name/email/phone/company/note/opening balance).
export async function updateCustomer(id: string, input: {
  firstName?: string; lastName?: string; email?: string; phone?: string;
  company?: string; note?: string; openingBalance?: number;
}): Promise<void> {
  const cInput: Record<string, unknown> = { id };
  if (input.firstName !== undefined) cInput.firstName = input.firstName.trim();
  if (input.lastName !== undefined) cInput.lastName = input.lastName.trim();
  if (input.email !== undefined) cInput.email = input.email.trim() || null;
  if (input.phone !== undefined) cInput.phone = input.phone.trim() || null;
  if (input.note !== undefined) cInput.note = input.note.trim();
  const res = await adminGraphQL<{ customerUpdate: { userErrors: { field: string[]; message: string }[] } }>(
    `mutation($input: CustomerInput!) { customerUpdate(input: $input) { userErrors { field message } } }`,
    { input: cInput },
  );
  if (res.customerUpdate.userErrors.length) throw new ShopifyError(res.customerUpdate.userErrors.map((e) => e.message).join("; "));

  const mfs: { ownerId: string; namespace: string; key: string; type: string; value: string }[] = [];
  if (input.company !== undefined && input.company.trim()) mfs.push({ ownerId: id, namespace: LEDGER_NS, key: "company", type: "single_line_text_field", value: input.company.trim() });
  if (input.openingBalance !== undefined) mfs.push({ ownerId: id, namespace: LEDGER_NS, key: "opening_balance", type: "number_decimal", value: String(Math.max(0, input.openingBalance)) });
  if (mfs.length) {
    const mr = await adminGraphQL<{ metafieldsSet: { userErrors: { message: string }[] } }>(
      `mutation($m: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $m) { userErrors { field message } } }`,
      { m: mfs },
    );
    if (mr.metafieldsSet.userErrors.length) throw new ShopifyError(mr.metafieldsSet.userErrors.map((e) => e.message).join("; "));
  }
}

// Verify a storefront trade login: email + access code, and must be an approved
// (seg:online) customer. Returns the customer id on success.
export async function verifyTradeLogin(email: string, code: string): Promise<string | null> {
  if (!email.trim() || !code.trim()) return null;
  const d = await adminGraphQL<{
    customers: { edges: { node: { id: string; tags: string[]; code: { value: string } | null } }[] };
  }>(
    `query($q: String!) {
      customers(first: 1, query: $q) {
        edges { node { id tags code: metafield(namespace: "portal", key: "trade_code") { value } } }
      }
    }`,
    { q: `email:${email.trim()}` },
  );
  const node = d.customers.edges[0]?.node;
  if (!node) return null;
  if (!(node.tags ?? []).includes("seg:online")) return null; // must be approved
  if (!node.code?.value || node.code.value !== code.trim()) return null;
  return node.id;
}

// Generate & store a trade access code for a customer (portal side).
export async function setTradeCode(customerId: string): Promise<string> {
  const code = Array.from({ length: 8 }, () => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[Math.floor(Math.random() * 32)]).join("");
  const res = await adminGraphQL<{ metafieldsSet: { userErrors: { message: string }[] } }>(
    `mutation($mf: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $mf) { userErrors { field message } } }`,
    { mf: [{ ownerId: customerId, namespace: "portal", key: "trade_code", type: "single_line_text_field", value: code }] },
  );
  if (res.metafieldsSet.userErrors.length) throw new ShopifyError(res.metafieldsSet.userErrors.map((e) => e.message).join("; "));
  return code;
}

// Public storefront trade-account registration. Creates a Shopify customer tagged
// as a pending signup (NO wholesale segment — you approve it in the portal).
export async function registerCustomer(input: {
  firstName?: string; lastName?: string; email?: string; phone?: string; company?: string; note?: string;
}): Promise<{ id: string }> {
  if (!input.email?.trim()) throw new ShopifyError("An email address is required.");
  const customerInput: Record<string, unknown> = {
    firstName: input.firstName?.trim() || undefined,
    lastName: input.lastName?.trim() || undefined,
    email: input.email.trim(),
    phone: input.phone?.trim() || undefined,
    note: input.note?.trim() || undefined,
    tags: ["portal", "storefront-signup", "pending-approval"],
  };
  if (input.company?.trim()) {
    customerInput.metafields = [
      { namespace: LEDGER_NS, key: "company", type: "single_line_text_field", value: input.company.trim() },
    ];
  }
  const data = await adminGraphQL<{
    customerCreate: { customer: { id: string } | null; userErrors: { field: string[]; message: string }[] };
  }>(
    `mutation($input: CustomerInput!) { customerCreate(input: $input) { customer { id } userErrors { field message } } }`,
    { input: customerInput },
  );
  const errs = data.customerCreate.userErrors;
  if (errs.length) throw new ShopifyError(errs.map((e) => e.message).join("; "));
  if (!data.customerCreate.customer) throw new ShopifyError("Could not create the account.");
  return { id: data.customerCreate.customer.id };
}

export async function listCustomers(q?: string, segment?: SegmentKey): Promise<CustomerSummary[]> {
  // Build a Shopify customer search query combining free text + segment tag.
  const parts: string[] = [];
  if (q && q.trim()) parts.push(q.trim());
  if (segment) parts.push(`tag:'seg:${segment}'`);
  const query = parts.length ? parts.join(" AND ") : null;

  const data = await adminGraphQL<{
    customers: {
      edges: {
        node: {
          id: string;
          displayName: string;
          email: string | null;
          phone: string | null;
          numberOfOrders: string;
          tags: string[];
          updatedAt: string;
          amountSpent: { amount: string } | null;
          company: { value: string } | null;
          lastOrder: { createdAt: string } | null;
        };
      }[];
    };
  }>(
    `query($q: String) {
      customers(first: 100, query: $q, sortKey: UPDATED_AT, reverse: true) {
        edges { node {
          id displayName email phone numberOfOrders tags updatedAt
          amountSpent { amount }
          company: metafield(namespace: "${LEDGER_NS}", key: "company") { value }
          lastOrder { createdAt }
        } }
      }
    }`,
    { q: query },
  );
  return data.customers.edges.map((e) => ({
    id: e.node.id,
    name: e.node.displayName,
    company: e.node.company?.value ?? "",
    email: e.node.email ?? "",
    phone: e.node.phone ?? "",
    orders: Number(e.node.numberOfOrders ?? 0),
    totalSpent: e.node.amountSpent?.amount ?? "0",
    segments: segmentsFromTags(e.node.tags ?? []),
    updatedAt: e.node.updatedAt,
    lastOrderAt: e.node.lastOrder?.createdAt ?? null,
  }));
}

// ---- Backup -------------------------------------------------------------

export type CustomerBackupRow = CustomerSummary & {
  firstName: string;
  lastName: string;
  note: string;
  tags: string[];
  tradeCode: string;
  openingBalance: number;
  address: string[];
  ledger: Ledger;
};

/**
 * Every customer, with the parts of them that exist ONLY in metafields — the
 * payment ledger, opening balance, trade code, company.
 *
 * `listCustomers` takes the first 100 by last-updated, which is right for a
 * screen and wrong for a backup: past 100 customers the rest simply weren't in
 * the file, so their ledgers had no copy anywhere. This pages the whole book.
 *
 * It also reads the ledgers in the same query as the customer instead of calling
 * getCustomer once per row, which is what made the old backup 500 round-trips
 * (and is why it had to stop at 500 in the first place).
 */
export async function listAllCustomersWithFinancials(cap = 20_000): Promise<CustomerBackupRow[]> {
  const rows: CustomerBackupRow[] = [];
  let after: string | null = null;
  for (let page = 0; page < 250 && rows.length < cap; page++) {
    const d: {
      customers: {
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
        nodes: {
          id: string; displayName: string; firstName: string | null; lastName: string | null;
          email: string | null; phone: string | null; note: string | null; numberOfOrders: string;
          tags: string[]; updatedAt: string;
          amountSpent: { amount: string } | null;
          company: { value: string } | null;
          tradeCode: { value: string } | null;
          opening: { value: string } | null;
          ledger: { value: string } | null;
          defaultAddress: { address1: string | null; address2: string | null; city: string | null; zip: string | null; province: string | null; country: string | null } | null;
          lastOrder: { createdAt: string } | null;
        }[];
      };
    } = await adminGraphQL(
      `query($after: String) {
        customers(first: 100, after: $after, sortKey: ID) {
          pageInfo { hasNextPage endCursor }
          nodes {
            id displayName firstName lastName email phone note numberOfOrders tags updatedAt
            lastOrder { createdAt }
            amountSpent { amount }
            company: metafield(namespace: "${LEDGER_NS}", key: "company") { value }
            tradeCode: metafield(namespace: "${LEDGER_NS}", key: "trade_code") { value }
            opening: metafield(namespace: "${LEDGER_NS}", key: "opening_balance") { value }
            ledger: metafield(namespace: "${LEDGER_NS}", key: "${LEDGER_KEY}") { value }
            defaultAddress { address1 address2 city zip province country }
          }
        }
      }`,
      { after },
    );
    for (const c of d.customers.nodes) {
      let ledger: Ledger = { payments: [] };
      if (c.ledger?.value) {
        try {
          const parsed = JSON.parse(c.ledger.value);
          ledger = { payments: Array.isArray(parsed.payments) ? parsed.payments : [], creditLimit: parsed.creditLimit };
        } catch { /* a corrupt ledger backs up as empty rather than failing the whole run */ }
      }
      const a = c.defaultAddress;
      rows.push({
        id: c.id,
        name: c.displayName,
        company: c.company?.value ?? "",
        email: c.email ?? "",
        phone: c.phone ?? "",
        orders: Number(c.numberOfOrders ?? 0),
        totalSpent: c.amountSpent?.amount ?? "0",
        segments: segmentsFromTags(c.tags ?? []),
        updatedAt: c.updatedAt,
        lastOrderAt: c.lastOrder?.createdAt ?? null,
        firstName: c.firstName ?? "",
        lastName: c.lastName ?? "",
        note: c.note ?? "",
        tags: c.tags ?? [],
        tradeCode: c.tradeCode?.value ?? "",
        openingBalance: Number(c.opening?.value ?? 0) || 0,
        address: a ? [a.address1, a.address2, a.city, a.province, a.zip, a.country].filter((x): x is string => !!x) : [],
        ledger,
      });
    }
    if (!d.customers.pageInfo.hasNextPage) break;
    after = d.customers.pageInfo.endCursor;
  }
  return rows;
}

// Replace a customer's segment tags (keeps all non-segment tags intact).
export async function setCustomerSegments(id: string, segments: SegmentKey[]): Promise<SegmentKey[]> {
  const cur = await adminGraphQL<{ customer: { tags: string[] } | null }>(
    `query($id: ID!) { customer(id: $id) { tags } }`,
    { id },
  );
  if (!cur.customer) throw new ShopifyError("Customer not found.");
  const kept = (cur.customer.tags ?? []).filter((t) => !isSegmentTag(t));
  const tags = [...kept, ...tagsForSegments(segments)];
  const res = await adminGraphQL<{
    customerUpdate: { customer: { id: string } | null; userErrors: { field: string[]; message: string }[] };
  }>(
    `mutation($input: CustomerInput!) {
      customerUpdate(input: $input) { customer { id } userErrors { field message } }
    }`,
    { input: { id, tags } },
  );
  const errs = res.customerUpdate.userErrors;
  if (errs.length) throw new ShopifyError(errs.map((e) => e.message).join("; "));
  return segments;
}

export async function getCustomer(id: string): Promise<CustomerDetail> {
  const data = await adminGraphQL<{
    customer: {
      id: string;
      displayName: string;
      firstName: string | null;
      lastName: string | null;
      email: string | null;
      phone: string | null;
      note: string | null;
      numberOfOrders: string;
      tags: string[];
      updatedAt: string;
      amountSpent: { amount: string } | null;
      company: { value: string } | null;
      tradeCode: { value: string } | null;
      opening: { value: string } | null;
      defaultAddress: { address1: string | null; address2: string | null; city: string | null; zip: string | null; province: string | null; country: string | null } | null;
      ledger: { value: string } | null;
      lastOrder: { createdAt: string } | null;
    } | null;
  }>(
    `query($id: ID!) {
      customer(id: $id) {
        id displayName firstName lastName email phone note numberOfOrders tags updatedAt
        lastOrder { createdAt }
        amountSpent { amount }
        company: metafield(namespace: "${LEDGER_NS}", key: "company") { value }
        tradeCode: metafield(namespace: "${LEDGER_NS}", key: "trade_code") { value }
        opening: metafield(namespace: "${LEDGER_NS}", key: "opening_balance") { value }
        defaultAddress { address1 address2 city zip province country }
        ledger: metafield(namespace: "${LEDGER_NS}", key: "${LEDGER_KEY}") { value }
      }
    }`,
    { id },
  );
  const c = data.customer;
  if (!c) throw new ShopifyError("Customer not found.");

  // Draft orders (our invoices) aren't a field on Customer — query them at the
  // root, filtered to THIS customer only, paging through all of them so
  // customers with >100 invoices don't lose older bills and their payments.
  const numericId = id.split("/").pop() ?? id;
  type DraftOrderNode = {
    id: string;
    name: string;
    status: string;
    totalPrice: string;
    createdAt: string;
    completedAt: string | null;
    invoiceUrl: string | null;
    payments: { value: string } | null;
    paidMethod: { value: string } | null;
    payMethod: { value: string } | null;
  };
  const draftOrderNodes: DraftOrderNode[] = [];
  let after: string | null = null;
  const draftQuery = `customer_id:${numericId} AND -tag:voided AND -tag:deleted`;
  for (let page = 0; page < 50; page++) {
    const dd: {
      draftOrders: {
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
        edges: { node: DraftOrderNode }[];
      };
    } = await adminGraphQL(
      `query($q: String!, $after: String) {
        draftOrders(first: 100, reverse: true, query: $q, after: $after) {
          pageInfo { hasNextPage endCursor }
          edges { node {
            id name status totalPrice createdAt completedAt invoiceUrl
            payments: metafield(namespace: "portal", key: "payments") { value }
            paidMethod: metafield(namespace: "portal", key: "paid_method") { value }
            payMethod: metafield(namespace: "portal", key: "pay_method") { value }
          } }
        }
      }`,
      { q: draftQuery, after },
    );
    for (const e of dd.draftOrders.edges) draftOrderNodes.push(e.node);
    if (!dd.draftOrders.pageInfo.hasNextPage) break;
    after = dd.draftOrders.pageInfo.endCursor;
  }

  let ledger: Ledger = { payments: [] };
  if (c.ledger?.value) {
    try {
      ledger = JSON.parse(c.ledger.value);
      if (!Array.isArray(ledger.payments)) ledger.payments = [];
    } catch {
      ledger = { payments: [] };
    }
  }
  return {
    id: c.id,
    name: c.displayName,
    firstName: c.firstName ?? "",
    lastName: c.lastName ?? "",
    company: c.company?.value ?? "",
    email: c.email ?? "",
    phone: c.phone ?? "",
    note: c.note ?? "",
    tags: c.tags ?? [],
    tradeCode: c.tradeCode?.value ?? "",
    openingBalance: c.opening?.value ? parseFloat(c.opening.value) || 0 : 0,
    address: c.defaultAddress
      ? [c.defaultAddress.address1, c.defaultAddress.address2, [c.defaultAddress.city, c.defaultAddress.province].filter(Boolean).join(", "), c.defaultAddress.zip, c.defaultAddress.country].map((s) => (s || "").trim()).filter(Boolean)
      : [],
    segments: segmentsFromTags(c.tags ?? []),
    orders: Number(c.numberOfOrders ?? 0),
    totalSpent: c.amountSpent?.amount ?? "0",
    updatedAt: c.updatedAt,
    lastOrderAt: c.lastOrder?.createdAt ?? null,
    ledger,
    invoices: draftOrderNodes.map((node) => {
      const total = parseFloat(node.totalPrice) || 0;
      // Any partial payments recorded against the invoice (date/amount/method).
      let paymentEntries: Payment[] = [];
      if (node.payments?.value) {
        try {
          const arr = JSON.parse(node.payments.value);
          if (Array.isArray(arr)) {
            paymentEntries = arr.map((p: { date?: string; amount?: number; method?: string; note?: string }) => ({
              date: p.date || node.createdAt,
              amount: Number(p.amount) || 0,
              method: p.method || "cash",
              note: p.note || "",
            }));
          }
        } catch { /* ignore */ }
      }
      // A COMPLETED draft order is a finished sale — paid in full (money taken at
      // the till / via the order). Otherwise use any partial payments recorded.
      let amountPaid = 0;
      if (node.status === "COMPLETED") {
        amountPaid = total;
        // Show the settlement in payment history: keep any recorded partials and
        // add a synthetic record for the remainder taken at completion.
        const recorded = paymentEntries.reduce((s, p) => s + p.amount, 0);
        if (recorded < total - 0.001) {
          // How it was actually settled, not the word "paid": this entry is what
          // the customer's payment history shows and what its method filter
          // filters on, so labelling every settled bill "paid" hid all of them
          // from the cash and card views. The invoice list already dates and
          // labels this entry from paid_method — same rule here.
          paymentEntries = [...paymentEntries, {
            date: node.completedAt || node.createdAt,
            amount: Math.round((total - recorded) * 100) / 100,
            method: node.paidMethod?.value || node.payMethod?.value || "paid",
            note: "Marked paid",
          }];
        }
      } else {
        amountPaid = paymentEntries.reduce((s, p) => s + p.amount, 0);
      }
      const balance = Math.max(0, total - amountPaid);
      return {
        id: node.id,
        name: node.name,
        status: node.status,
        total: node.totalPrice,
        createdAt: node.createdAt,
        invoiceUrl: node.invoiceUrl,
        amountPaid,
        balance,
        paymentEntries,
      };
    }),
  };
}

// Money actually RECEIVED in a date window, wherever it landed: payments recorded
// against ANY bill (including one raised weeks ago) plus on-account credits.
//
// Deliberately NOT "the paid portion of bills raised today" — that was the old
// behaviour, and it reported £0 received on a day when a customer walked in and
// settled an old invoice, because the only bill dated that day was still unpaid.
export function receivedBetween(c: CustomerDetail, start: Date, end: Date): number {
  const from = +start, to = +end;
  const within = (iso: string) => { const t = +new Date(iso); return t >= from && t < to; };
  const onBills = c.invoices.reduce(
    (s, i) => s + i.paymentEntries.filter((p) => within(p.date)).reduce((a, p) => a + (Number(p.amount) || 0), 0),
    0,
  );
  const onAccount = c.ledger.payments.filter((p) => within(p.date)).reduce((a, p) => a + (Number(p.amount) || 0), 0);
  return Math.round((onBills + onAccount) * 100) / 100;
}

// Bulk: add/remove segment tags across many customers (uses tagsAdd/tagsRemove — no read needed).
export async function bulkCustomerSegments(
  ids: string[],
  segments: SegmentKey[],
  mode: "add" | "remove",
): Promise<{ ok: number; failed: number }> {
  const tags = tagsForSegments(segments);
  if (!tags.length || !ids.length) return { ok: 0, failed: 0 };
  const mutation = mode === "add"
    ? `mutation($id: ID!, $tags: [String!]!) { tagsAdd(id: $id, tags: $tags) { userErrors { message } } }`
    : `mutation($id: ID!, $tags: [String!]!) { tagsRemove(id: $id, tags: $tags) { userErrors { message } } }`;
  let ok = 0, failed = 0;
  for (const id of ids) {
    try {
      const r = await adminGraphQL<{ tagsAdd?: { userErrors: { message: string }[] }; tagsRemove?: { userErrors: { message: string }[] } }>(mutation, { id, tags });
      const errs = (r.tagsAdd ?? r.tagsRemove)?.userErrors ?? [];
      if (errs.length) failed++; else ok++;
    } catch { failed++; }
  }
  return { ok, failed };
}

export async function deleteCustomer(id: string): Promise<void> {
  const d = await adminGraphQL<{ customerDelete: { deletedCustomerId: string | null; userErrors: { message: string }[] } }>(
    `mutation($id: ID!) { customerDelete(input: { id: $id }) { deletedCustomerId userErrors { field message } } }`,
    { id },
  );
  if (d.customerDelete.userErrors.length) throw new ShopifyError(d.customerDelete.userErrors.map((e) => e.message).join("; "));
}

export async function bulkDeleteCustomers(ids: string[]): Promise<{ ok: number; failed: number }> {
  let ok = 0, failed = 0;
  for (const id of ids) {
    try { await deleteCustomer(id); ok++; } catch { failed++; }
  }
  return { ok, failed };
}

// Read just the account ledger (lighter than getCustomer).
async function readLedger(customerId: string): Promise<Ledger> {
  const d = await adminGraphQL<{ customer: { ledger: { value: string } | null } | null }>(
    `query($id: ID!) { customer(id: $id) { ledger: metafield(namespace: "${LEDGER_NS}", key: "${LEDGER_KEY}") { value } } }`,
    { id: customerId },
  );
  let ledger: Ledger = { payments: [] };
  if (d.customer?.ledger?.value) {
    try {
      const parsed = JSON.parse(d.customer.ledger.value);
      ledger = { payments: Array.isArray(parsed.payments) ? parsed.payments : [], creditLimit: parsed.creditLimit };
    } catch { ledger = { payments: [] }; }
  }
  return ledger;
}

async function writeLedger(customerId: string, ledger: Ledger): Promise<void> {
  const res = await adminGraphQL<{ metafieldsSet: { userErrors: { message: string }[] } }>(
    `mutation($mf: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $mf) { userErrors { field message } } }`,
    { mf: [{ ownerId: customerId, namespace: LEDGER_NS, key: LEDGER_KEY, type: "json", value: JSON.stringify(ledger) }] },
  );
  if (res.metafieldsSet.userErrors.length) throw new ShopifyError(res.metafieldsSet.userErrors.map((e) => e.message).join("; "));
}

/**
 * Restore a customer's financial metafields (ledger + opening balance) from a
 * backup. Overwrites in place on an EXISTING customer, matched by id — it never
 * creates or deletes a customer, so it cannot duplicate Shopify records. If the
 * customer no longer exists, metafieldsSet errors and the caller skips it.
 */
export async function restoreCustomerFinancials(
  id: string,
  data: { ledger?: Ledger; openingBalance?: number },
): Promise<void> {
  const mf: { ownerId: string; namespace: string; key: string; type: string; value: string }[] = [];
  if (data.ledger) {
    mf.push({ ownerId: id, namespace: LEDGER_NS, key: LEDGER_KEY, type: "json", value: JSON.stringify(data.ledger) });
  }
  if (data.openingBalance !== undefined) {
    mf.push({ ownerId: id, namespace: LEDGER_NS, key: "opening_balance", type: "number_decimal", value: String(Math.max(0, data.openingBalance)) });
  }
  if (!mf.length) return;
  const res = await adminGraphQL<{ metafieldsSet: { userErrors: { message: string }[] } }>(
    `mutation($mf: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $mf) { userErrors { field message } } }`,
    { mf },
  );
  if (res.metafieldsSet.userErrors.length) throw new ShopifyError(res.metafieldsSet.userErrors.map((e) => e.message).join("; "));
}

export async function addPayment(customerId: string, payment: Payment): Promise<Ledger> {
  const ledger = await readLedger(customerId);
  ledger.payments = [...ledger.payments, payment];
  await writeLedger(customerId, ledger);
  return ledger;
}

export type PaymentAllocation = {
  settled: { id: string; name: string; amount: number }[]; // invoices auto-marked paid
  partial: { id: string; name: string; amount: number } | null; // part-payment on the oldest remaining bill
  creditedToAccount: number; // true surplus (no open bills) recorded as an account credit
};

// Apply a payment to a customer's OPEN invoices, oldest-first:
//  1) every bill it can FULLY cover is auto-completed (marked PAID) — bills too big
//     to clear are skipped, not blocking, so the payment still clears what it can;
//  2) any remainder is applied as a PART payment to the oldest bill still open
//     (reducing its due), so the money always lands on a bill;
//  3) only if there are no open bills at all does the surplus become an account credit.
// Walk a customer's open bills oldest first, putting money onto each in turn.
//
// Strict FIFO: a bill too large to clear outright is PART-paid and the walk
// stops there, so the oldest debt is always what gets reduced first. (An earlier
// version skipped bills it couldn't clear and settled newer ones instead, which
// cleared recent invoices while the oldest debt aged indefinitely.)
//
// `onApplied` fires after each bill is actually changed, so callers that have to
// keep another store in step — the account ledger — can write it down before the
// next Shopify call gets a chance to fail.
type ApplyStep = { kind: "settled" | "part"; id: string; name: string; amount: number };

async function applyToOpenBills(
  customerId: string,
  amount: number,
  opts: { method: string; date: string; note?: string },
  onApplied?: (step: ApplyStep) => Promise<void>,
): Promise<{ settled: PaymentAllocation["settled"]; partial: PaymentAllocation["partial"]; remaining: number; ledger: Ledger }> {
  const detail = await getCustomer(customerId);
  const open = detail.invoices
    .filter((i) => i.status !== "COMPLETED" && Number(i.balance) > 0.001)
    .sort((a, b) => +new Date(a.createdAt) - +new Date(b.createdAt));

  let remaining = amount;
  const settled: PaymentAllocation["settled"] = [];
  let partial: PaymentAllocation["partial"] = null;

  for (const inv of open) {
    if (remaining <= 0.001) break;
    const bal = Number(inv.balance);
    if (bal <= remaining + 0.001) {
      // Pass the method: this money arrived today by opts.method, whatever the
      // bill was originally expected to be settled with.
      await completeInvoice(inv.id, false, opts.method); // fully covered → mark paid
      remaining -= bal;
      settled.push({ id: inv.id, name: inv.name, amount: bal });
      await onApplied?.({ kind: "settled", id: inv.id, name: inv.name, amount: bal });
    } else {
      const amt = Math.round(remaining * 100) / 100;
      await addInvoicePayment(inv.id, { date: opts.date, amount: amt, method: opts.method, note: opts.note || "Part payment" });
      partial = { id: inv.id, name: inv.name, amount: amt };
      remaining = 0;
      await onApplied?.({ kind: "part", id: inv.id, name: inv.name, amount: amt });
      break;
    }
  }

  return { settled, partial, remaining, ledger: detail.ledger };
}

// Record a payment against a customer: clear their oldest bills first, and hold
// any true surplus (nothing left to pay) as an account credit.
export async function allocatePayment(
  customerId: string,
  amount: number,
  opts: { method?: string; date?: string; note?: string } = {},
): Promise<{ ledger: Ledger; allocation: PaymentAllocation }> {
  const method = opts.method || "cash";
  const date = opts.date || new Date().toISOString();

  const { settled, partial, remaining, ledger: current } = await applyToOpenBills(
    customerId, amount, { method, date, note: opts.note },
  );

  let ledger = current;
  const leftover = Math.max(0, Math.round(remaining * 100) / 100);
  if (leftover > 0.001) {
    ledger = await addPayment(customerId, { date, amount: leftover, method, note: opts.note || "Payment on account (credit)" });
  }
  return { ledger, allocation: { settled, partial, creditedToAccount: leftover } };
}

// Move any "on account" credit onto the customer's open bills (fixes credits that
// were recorded before per-bill allocation existed). Clears the ledger, then
// re-allocates the total across bills; genuine surplus returns to the account.
// Consume `amount` from the front of a payment list (oldest credits first),
// returning what's left. A partly-used entry keeps its original date/method so
// the remaining credit still shows where it came from.
function consumeCredits(payments: Payment[], amount: number): Payment[] {
  let left = amount;
  const out: Payment[] = [];
  for (const p of payments) {
    const amt = Number(p.amount) || 0;
    if (left <= 0.001) { out.push(p); continue; }
    if (amt <= left + 0.001) { left -= amt; continue; }   // fully consumed → drop
    out.push({ ...p, amount: Math.round((amt - left) * 100) / 100 });
    left = 0;
  }
  return out;
}

// Push a customer's account credit onto their open bills.
//
// The ledger is written down step by step, immediately after each bill is
// actually settled. That ordering is deliberate: this makes several Shopify
// calls, and any of them can fail (a throttle is enough). Clearing the ledger
// up-front — as this used to — meant a failure part-way through destroyed the
// customer's credit with no record of it anywhere. Now a failure just stops,
// leaving the ledger holding exactly the credit that hasn't been applied yet.
export async function reapplyAccountCredits(customerId: string): Promise<{ ledger: Ledger; allocation: PaymentAllocation }> {
  const ledger0 = await readLedger(customerId);
  const total = ledger0.payments.reduce((s, p) => s + (Number(p.amount) || 0), 0);
  if (total <= 0.001) return { ledger: ledger0, allocation: { settled: [], partial: null, creditedToAccount: 0 } };

  const method = ledger0.payments[0]?.method || "cash";
  const date = new Date().toISOString();
  let ledger = ledger0;

  // Write the ledger down immediately after each bill actually changes, so a
  // failure part-way leaves it holding exactly the credit not yet applied.
  const { settled, partial, remaining } = await applyToOpenBills(
    customerId,
    total,
    { method, date, note: "Re-applied account credit" },
    async (step) => {
      ledger = { ...ledger, payments: consumeCredits(ledger.payments, step.amount) };
      await writeLedger(customerId, ledger);
    },
  );

  // Anything left simply stays on account — no open bills to put it against.
  return { ledger, allocation: { settled, partial, creditedToAccount: Math.max(0, Math.round(remaining * 100) / 100) } };
}

// Revoke (delete) an account payment by its index in the stored ledger.
export async function removePayment(customerId: string, index: number): Promise<Ledger> {
  const ledger = await readLedger(customerId);
  if (index < 0 || index >= ledger.payments.length) throw new ShopifyError("Payment not found.");
  ledger.payments.splice(index, 1);
  await writeLedger(customerId, ledger);
  return ledger;
}

// Edit an account payment (amount / method / note / date) by index.
export async function updatePaymentAt(
  customerId: string,
  index: number,
  patch: Partial<Payment>,
): Promise<Ledger> {
  const ledger = await readLedger(customerId);
  const p = ledger.payments[index];
  if (!p) throw new ShopifyError("Payment not found.");
  if (patch.amount != null) {
    if (patch.amount <= 0) throw new ShopifyError("Amount must be greater than zero.");
    p.amount = patch.amount;
  }
  if (patch.method) p.method = patch.method;
  if (patch.note != null) p.note = patch.note;
  if (patch.date) p.date = patch.date;
  await writeLedger(customerId, ledger);
  return ledger;
}
