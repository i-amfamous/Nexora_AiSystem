import type { Context } from '../types.js';
import type { Store } from '../store.js';

export interface AgentContext extends Context {
  agentId: string;
  automationLevel: 'suggest' | 'prepare' | 'execute';
}

export interface ToolDefinition {
  name: string;
  description: string;
  risk: 'low' | 'high';
  /** Tools that only read data never need an approval. */
  readOnly: boolean;
  handler: (store: Store, ctx: AgentContext, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

const STOP_WORDS = new Set(['the', 'and', 'for', 'you', 'have', 'with', 'please', 'can', 'what', 'how', 'much', 'many', 'does', 'any', 'are', 'stock', 'price', 'available', 'need', 'want', 'like', 'some', 'this', 'that', 'there', 'your', 'our', 'order', 'buy', 'get', 'how', 'its', 'pack', 'packs', 'box', 'boxes']);

function words(text: string): string[] {
  return String(text || '').toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').split(/\s+/)
    .map((word) => (/^\d+$/.test(word) ? word : word.replace(/s$/, '')))
    .filter((word) => (/\d/.test(word) || word.length >= 3) && !STOP_WORDS.has(word));
}

/**
 * Find catalogue products mentioned in free text. Matching is done on the
 * product's own name and SKU, so the agent can only talk about products that
 * really exist (FR-11.7).
 */
export async function matchProducts(store: Store, ctx: Context, text: string, limit = 3): Promise<Record<string, unknown>[]> {
  const products = await store.list<Record<string, unknown>>('products', undefined, ctx);
  const query = words(text);
  const lowerText = String(text || '').toLowerCase();
  const scored = products.map((product) => {
    const sku = String(product.sku || '').toLowerCase();
    if (sku && lowerText.includes(sku)) return { product, score: 100 };
    const nameWords = words(String(product.name || ''));
    const score = nameWords.filter((word) => query.includes(word)).length;
    return { product, score: nameWords.length ? score / nameWords.length + score : 0 };
  }).filter((entry) => entry.score > 0);
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((entry) => entry.product);
}

async function quantityOf(store: Store, ctx: Context, product: Record<string, unknown>): Promise<number> {
  const inventory = await store.find<Record<string, unknown>>('inventory', (i) => i.productId === product.id, ctx);
  return Number(inventory?.quantity ?? product.stock ?? 0);
}

/** Read quantities such as "6 whiteboards" or "10 packs of box files" for matched products. */
function requestedQuantities(text: string, products: Record<string, unknown>[]): { productId: string; quantity: number }[] {
  const lower = String(text || '').toLowerCase();
  const lines: { productId: string; quantity: number }[] = [];
  for (const product of products) {
    const nameWords = words(String(product.name || ''));
    let quantity = 0;
    for (const word of nameWords) {
      const pattern = new RegExp(`(\\d{1,5})\\s+(?:[a-z]+\\s+){0,3}${word}`, 'i');
      const match = pattern.exec(lower);
      if (match) { quantity = Number(match[1]); break; }
    }
    if (quantity > 0) lines.push({ productId: String(product.id), quantity });
  }
  return lines;
}

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: 'get_product_availability',
    description: 'Returns authoritative product price and stock information from the inventory module.',
    risk: 'low',
    readOnly: true,
    async handler(store, ctx, args) {
      const id = args.productId ? String(args.productId) : '';
      let products: Record<string, unknown>[] = [];
      if (id) {
        products = await store.list<Record<string, unknown>>('products', (p) => p.id === id || String(p.sku).toLowerCase() === id.toLowerCase(), ctx);
      } else {
        products = await matchProducts(store, ctx, String(args.prompt || ''));
      }
      if (!products.length) return { found: false, message: 'No matching product was found in the catalogue.' };
      const items = [];
      for (const product of products) {
        const quantity = await quantityOf(store, ctx, product);
        items.push({
          productId: product.id,
          name: product.name,
          sku: product.sku,
          price: Number(product.price || 0),
          currency: product.currency || 'GHS',
          available: quantity > 0,
          quantity
        });
      }
      return { found: true, ...items[0], items };
    }
  },
  {
    name: 'get_customer',
    description: 'Returns permitted customer profile information for the customer in this conversation.',
    risk: 'low',
    readOnly: true,
    async handler(store, ctx, args) {
      const id = String(args.customerId || '');
      if (!id) return { found: false, message: 'No customer is linked to this request.' };
      const customer = await store.get<Record<string, unknown>>('customers', id, ctx);
      if (!customer) return { found: false, message: 'No matching customer was found.' };
      return {
        found: true,
        customerId: customer.id,
        name: customer.name,
        company: customer.company || '',
        city: customer.city || '',
        tags: customer.tags || []
      };
    }
  },
  {
    name: 'get_order',
    description: 'Returns an order status and total calculated from recorded order items.',
    risk: 'low',
    readOnly: true,
    async handler(store, ctx, args) {
      let id = String(args.orderId || '');
      if (!id) id = /\bORD-\d+\b/i.exec(String(args.prompt || ''))?.[0]?.toUpperCase() || '';
      let order = id ? await store.get<Record<string, unknown>>('orders', id, ctx) : null;
      if (!order && !id && args.customerId) {
        const orders = await store.list<Record<string, unknown>>('orders', (o) => o.customer === args.customerId, ctx);
        order = orders.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0] || null;
      }
      if (!order) return { found: false, message: id ? `Order ${id} was not found.` : 'No order was found for this customer.' };
      if (args.customerId && order.customer !== args.customerId) return { found: false, message: 'That order does not belong to this customer.' };
      const items = await store.list<Record<string, unknown>>('orderItems', (i) => i.orderId === order!.id, ctx);
      const total = Number(order.total ?? items.reduce((sum, item) => sum + Number(item.lineTotal || 0), 0));
      return { found: true, orderId: order.id, status: order.status, paymentStatus: order.pay, total, itemCount: items.length };
    }
  },
  {
    name: 'list_low_stock',
    description: 'Lists products at or below their configured low-stock threshold.',
    risk: 'low',
    readOnly: true,
    async handler(store, ctx) {
      const products = await store.list<Record<string, unknown>>('products', undefined, ctx);
      const items = [];
      for (const product of products) {
        const quantity = await quantityOf(store, ctx, product);
        if (quantity <= Number(product.threshold ?? 0)) items.push({ id: product.id, name: product.name, stock: quantity, threshold: product.threshold, supplier: product.supplier || null });
      }
      items.sort((a, b) => (Number(a.stock) / Math.max(1, Number(a.threshold))) - (Number(b.stock) / Math.max(1, Number(b.threshold))));
      return { count: items.length, items: items.slice(0, 20) };
    }
  },
  {
    name: 'get_finance_summary',
    description: 'Returns a summary of authorised invoice and expense records.',
    risk: 'low',
    readOnly: true,
    async handler(store, ctx, args) {
      const invoices = await store.list<Record<string, unknown>>('invoices', (invoice) => invoice.status !== 'Cancelled', ctx);
      const expenses = await store.list<Record<string, unknown>>('expenses', (expense) => expense.status !== 'Rejected', ctx);
      const customerId = String(args.customerId || '');
      const scoped = customerId ? invoices.filter((invoice) => invoice.customer === customerId) : invoices;
      return {
        invoiceCount: scoped.length,
        outstanding: scoped.reduce((sum, invoice) => sum + Math.max(0, Number(invoice.total || 0) - Number(invoice.paid || 0)), 0),
        overdue: scoped.filter((invoice) => invoice.status === 'Overdue').length,
        expenseTotal: customerId ? undefined : expenses.reduce((sum, expense) => sum + Number(expense.amount || 0), 0),
        // Agents never confirm money received; that comes only from a provider.
        paymentVerified: false
      };
    }
  },
  {
    name: 'get_task_summary',
    description: 'Returns open and overdue task counts.',
    risk: 'low',
    readOnly: true,
    async handler(store, ctx) {
      const tasks = await store.list<Record<string, unknown>>('tasks', undefined, ctx);
      return {
        total: tasks.length,
        open: tasks.filter((task) => !['Done', 'Completed'].includes(String(task.status))).length,
        overdue: tasks.filter((task) => task.overdue === true && !['Done', 'Completed'].includes(String(task.status))).length
      };
    }
  },
  {
    name: 'get_analytics',
    description: 'Returns recorded business metrics for an authorised summary.',
    risk: 'low',
    readOnly: true,
    async handler(store, ctx) {
      const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
      const orders = await store.list<Record<string, unknown>>('orders', (o) => String(o.createdAt || '') >= since && !['Cancelled', 'Draft'].includes(String(o.status)), ctx);
      const conversations = await store.list<Record<string, unknown>>('conversations', (c) => String(c.createdAt || '') >= since, ctx);
      return {
        ordersLast30Days: orders.length,
        salesLast30Days: orders.reduce((sum, order) => sum + Number(order.total || 0), 0),
        conversationsLast30Days: conversations.length
      };
    }
  },
  {
    name: 'create_task',
    description: 'Creates a low-risk internal task after permission and automation-level checks.',
    risk: 'low',
    readOnly: false,
    async handler(store, ctx, args) {
      if (ctx.automationLevel !== 'execute') return { requiresApproval: true, proposal: { title: args.title, who: args.who } };
      return await store.insert('tasks', {
        title: String(args.title || 'AI recommended follow-up'),
        who: String(args.who || ''),
        due: String(args.due || ''),
        priority: String(args.priority || 'Medium'),
        status: 'To do',
        overdue: false,
        source: `Agent ${ctx.agentId}`,
        fromAgent: ctx.agentId
      }, ctx);
    }
  },
  {
    name: 'categorise_conversation',
    description: 'Sets the category of the conversation from the customer message.',
    risk: 'low',
    readOnly: false,
    async handler(store, ctx, args) {
      const conversationId = String(args.conversationId || '');
      if (!conversationId) return { found: false, message: 'No conversation to categorise.' };
      const category = categorise(String(args.prompt || ''));
      if (!category) return { found: false, message: 'No category could be inferred.' };
      await store.update('conversations', conversationId, { category }, ctx);
      return { category };
    }
  },
  {
    name: 'reply_to_conversation',
    description: 'Lets the agent send replies in conversations it is handling. Replies are blocked once a person takes over.',
    risk: 'low',
    readOnly: true,
    async handler() {
      // The orchestrator sends the reply through the communication module, which
      // enforces human takeover and channel rules. This entry exists so the
      // permission can be granted or withdrawn per agent.
      return { allowed: true };
    }
  },
  {
    name: 'prepare_order_draft',
    description: 'Prepares a draft order from the customer message. A person must confirm it.',
    risk: 'high',
    readOnly: false,
    async handler(store, ctx, args) {
      const customerId = String(args.customerId || '');
      if (!customerId) return { found: false, message: 'A draft order needs a known customer.' };
      const products = await matchProducts(store, ctx, String(args.prompt || ''), 5);
      const lines = requestedQuantities(String(args.prompt || ''), products);
      if (!lines.length) return { found: false, message: 'No products with quantities were found in the message.' };
      return { requiresApproval: true, proposal: { type: 'orderDraft', customerId, conversationId: args.conversationId || null, lines } };
    }
  },
  {
    name: 'prepare_purchase_request',
    description: 'Prepares a purchase request for human approval; it never commits the request.',
    risk: 'high',
    readOnly: false,
    async handler(store, ctx, args) {
      let products = args.productId ? await store.list<Record<string, unknown>>('products', (p) => p.id === args.productId, ctx) : [];
      if (!products.length) products = await matchProducts(store, ctx, String(args.prompt || ''));
      if (!products.length) {
        const all = await store.list<Record<string, unknown>>('products', undefined, ctx);
        const low = [];
        for (const product of all) if (await quantityOf(store, ctx, product) <= Number(product.threshold ?? 0)) low.push(product);
        products = low;
      }
      products = products.filter((product) => product.supplier);
      if (!products.length) return { found: false, message: 'No product with a supplier needs restocking.' };
      // One request per supplier: take the supplier of the most urgent product.
      const supplier = String(products[0].supplier);
      const lines = [];
      let total = 0;
      for (const product of products.filter((p) => p.supplier === supplier).slice(0, 10)) {
        const quantity = await quantityOf(store, ctx, product);
        const threshold = Math.max(1, Number(product.threshold ?? 0));
        const order = Math.max(threshold * 2 - quantity, threshold);
        lines.push({ productId: product.id, quantity: order, name: product.name });
        total += order * Number(product.cost || product.price || 0);
      }
      return {
        requiresApproval: true,
        proposal: { type: 'purchaseRequest', supplier, lines, total, items: lines.map((line) => `${String(line.name)} x ${line.quantity}`).join(', ') }
      };
    }
  },
  {
    name: 'prepare_refund',
    description: 'Prepares a refund proposal; refunds always require human approval and trusted verification.',
    risk: 'high',
    readOnly: false,
    async handler(store, ctx, args) {
      const orderId = String(args.orderId || /\bORD-\d+\b/i.exec(String(args.prompt || ''))?.[0]?.toUpperCase() || '');
      const order = orderId ? await store.get<Record<string, unknown>>('orders', orderId, ctx) : null;
      const amount = Number(args.amount || 0);
      if (!order || !(amount > 0)) {
        return { found: false, escalate: true, message: 'A refund needs a known order and amount, so a person must review it.' };
      }
      return { requiresApproval: true, proposal: { type: 'refund', orderId, amount, customerId: order.customer } };
    }
  }
];

/** Rough category from the customer's words, used when an agent may categorise. */
export function categorise(text: string): string {
  const lower = text.toLowerCase();
  if (/refund|complain|broken|not working|damaged|faulty|wrong item|angry|disappoint/.test(lower)) return 'Complaint';
  if (/invoice|receipt|vat|tin\b/.test(lower)) return 'Invoice';
  if (/pay|paid|transfer|momo|mobile money|balance/.test(lower)) return 'Payment';
  if (/deliver|arrive|shipping|dispatch|when will/.test(lower)) return 'Delivery';
  if (/\border\b|buy|purchase|need \d|\d+ (?:units|pieces|packs|boxes)/.test(lower)) return 'Order enquiry';
  if (/price|cost|stock|available|warranty|spec|size|colou?r/.test(lower)) return 'Product question';
  return '';
}

export const TOOL_NAMES = TOOL_DEFINITIONS.map((tool) => tool.name);

/** Maps the tool keys shown on the agent screen to backend tools. */
export const AGENT_TOOL_MAP: Record<string, string> = {
  'products.search': 'get_product_availability', 'inventory.check_availability': 'get_product_availability',
  'orders.get': 'get_order', 'customers.get': 'get_customer', 'inventory.list': 'list_low_stock',
  'movements.list': 'list_low_stock', 'invoices.list': 'get_finance_summary', 'payments.list': 'get_finance_summary',
  'expenses.list': 'get_finance_summary', 'tasks.list': 'get_task_summary', 'tasks.create': 'create_task',
  'analytics.query': 'get_analytics', 'purchase_requests.create_draft': 'prepare_purchase_request',
  'reminders.prepare': 'get_finance_summary', 'conversations.reply': 'reply_to_conversation',
  'conversations.categorise': 'categorise_conversation', 'orders.create_draft': 'prepare_order_draft',
  'suppliers.get': 'list_low_stock', 'orders.list': 'get_analytics'
};

export function getTool(name: string): ToolDefinition | undefined {
  return TOOL_DEFINITIONS.find((tool) => tool.name === name);
}

export async function agentCanUseTool(store: Store, ctx: AgentContext, name: string): Promise<boolean> {
  const permissions = await store.list<Record<string, unknown>>(
    'agentPermissions',
    (p) => p.agentId === ctx.agentId && p.tool === name,
    ctx
  );
  return permissions.some((permission) => Boolean(permission.enabled));
}

export async function executeTool(
  store: Store,
  ctx: AgentContext,
  name: string,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const tool = getTool(name);
  if (!tool) throw new Error(`UNKNOWN_TOOL:${name}`);
  const allowed = await agentCanUseTool(store, ctx, name);
  const started = Date.now();
  let result: Record<string, unknown>;
  let status = 'Success';
  try {
    result = allowed
      ? await tool.handler(store, ctx, args)
      : { denied: true, message: `Agent ${ctx.agentId} is not permitted to use ${name}` };
    if (result.requiresApproval) status = 'Awaiting approval';
    if (result.denied) status = 'Denied';
  } catch (error) {
    status = 'Failed';
    result = { error: error instanceof Error ? error.message : String(error) };
  }
  const { prompt: _prompt, ...loggedArgs } = args;
  await store.insert('agentToolExecutions', {
    agentId: ctx.agentId,
    tool: name,
    args: loggedArgs,
    allowed,
    risk: tool.risk,
    status,
    durationMs: Date.now() - started,
    result: JSON.stringify(result).slice(0, 4000)
  }, ctx);
  return result;
}
