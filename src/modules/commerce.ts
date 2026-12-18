import { randomUUID } from 'node:crypto';
import type { Context } from '../core/types.js';
import type { Store } from '../core/store.js';
import { errors } from '../core/errors.js';
import { recordAudit } from '../core/audit.js';
import { bus } from '../core/events.js';
import { getAdapter } from '../core/webhooks.js';
import { addDays, displayDate, parseDueDate, todayIn } from '../core/dates.js';
import { employeeName, nextSequence, notifyEmployee, notifyPermission } from '../core/notify.js';
import { createApproval } from './approvals.js';

function emit(ctx: Context, type: string, payload: Record<string, unknown>): void {
  bus.emit('business-event', {
    type,
    businessId: ctx.businessId,
    payload,
    occurredAt: new Date().toISOString(),
    eventId: `${type}:${String(payload.orderId || payload.invoiceId || payload.paymentId || payload.productId || payload.requestId || '')}:${randomUUID().slice(0, 8)}`
  });
}

const round2 = (value: number): number => Math.round(value * 100) / 100;

/** Order lifecycle (FR-06.8). Each status lists the statuses it may move to. */
export const ORDER_TRANSITIONS: Record<string, string[]> = {
  Draft: ['Confirmed', 'Cancelled'],
  'On hold': ['Confirmed', 'Cancelled'],
  Confirmed: ['Processing', 'Cancelled'],
  Processing: ['Out for delivery', 'Cancelled'],
  'Out for delivery': ['Delivered', 'Cancelled'],
  Delivered: [],
  Cancelled: []
};

/** Statuses in which stock has been taken out of inventory for the order. */
const STOCK_HOLDING = new Set(['Confirmed', 'Processing', 'Out for delivery', 'Delivered']);

export type InvoiceStatus = 'Unpaid' | 'Partially paid' | 'Paid' | 'Overdue' | 'Cancelled';

/** Derive an invoice status from its balance and due date. */
export function invoiceStatus(invoice: Record<string, unknown>, today: string): InvoiceStatus {
  if (invoice.status === 'Cancelled') return 'Cancelled';
  const total = Number(invoice.total || 0);
  const paid = Number(invoice.paid || 0);
  if (paid >= total - 0.005) return 'Paid';
  const dueDate = String(invoice.dueDate || parseDueDate(invoice.due, today) || '');
  if (dueDate && dueDate < today) return 'Overdue';
  return paid > 0 ? 'Partially paid' : 'Unpaid';
}

async function businessToday(store: Store, ctx: Context): Promise<string> {
  const business = await store.get<Record<string, unknown>>('businesses', ctx.businessId, ctx);
  return todayIn(String(business?.timezone || 'UTC'));
}

/** Collections and candidate fields that may point at a customer record. */
const MERGE_REFERENCES: { collection: Parameters<Store['get']>[0]; fields: string[] }[] = [
  { collection: 'conversations', fields: ['customer', 'customerId'] },
  { collection: 'orders', fields: ['customer', 'customerId'] },
  { collection: 'invoices', fields: ['customer', 'customerId'] },
  { collection: 'leads', fields: ['customer', 'customerId'] },
  { collection: 'messages', fields: ['customerId', 'customer'] },
  { collection: 'tasks', fields: ['customer', 'customerId'] },
  { collection: 'customerIdentifiers', fields: ['customerId'] },
  { collection: 'purchaseRequests', fields: ['customer', 'customerId'] },
  { collection: 'salesActivities', fields: ['customer', 'customerId'] },
  { collection: 'notifications', fields: ['customerId', 'customer'] },
  { collection: 'payments', fields: ['customer', 'customerId'] }
];

const MERGE_SKIP_FIELDS = new Set(['id', 'businessId', 'createdAt', 'updatedAt', 'version', 'status', 'deletedAt', 'deletedBy', 'duplicateOf', 'value', 'orders']);

function isEmpty(value: unknown): boolean {
  return value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);
}

interface OrderLine { productId: string; quantity: number; unitPrice: number; lineTotal: number; name: string }

function orderLines(order: Record<string, unknown>): { productId: string; quantity: number }[] {
  const items = Array.isArray(order.items) ? order.items as unknown[] : [];
  return items.map((item) => Array.isArray(item)
    ? { productId: String(item[0]), quantity: Number(item[1]) }
    : { productId: String((item as Record<string, unknown>).productId), quantity: Number((item as Record<string, unknown>).quantity) });
}

/**
 * Stock is changed in one place so every change keeps the product, the inventory
 * row and the movement history in step, and threshold alerts fire consistently.
 */
export class InventoryModule {
  constructor(private store: Store) {}

  async available(ctx: Context, productId: string): Promise<number> {
    const product = await this.store.get<Record<string, unknown>>('products', productId, ctx);
    if (!product) return 0;
    const inventory = await this.store.find<Record<string, unknown>>('inventory', (i) => i.productId === productId, ctx);
    return Number(inventory?.quantity ?? product.stock ?? 0);
  }

  async changeStock(ctx: Context, productId: string, delta: number, details: { type: string; reason: string; reference?: string; actorType?: string }): Promise<{ product: Record<string, unknown>; movement: Record<string, unknown> }> {
    const product = await this.store.get<Record<string, unknown>>('products', productId, ctx);
    if (!product) throw errors.notFound(`Product ${productId} was not found`);
    if (!Number.isInteger(delta) || delta === 0) throw errors.badRequest('Enter a non-zero whole-number adjustment');
    const inventory = await this.store.find<Record<string, unknown>>('inventory', (i) => i.productId === productId, ctx);
    const current = Number(inventory?.quantity ?? product.stock ?? 0);
    const next = current + delta;
    if (next < 0) throw errors.conflict(`Not enough stock for ${String(product.name || productId)}: ${current} available`);
    const threshold = Number(product.threshold ?? 0);
    const result = await this.store.transaction(async () => {
      if (inventory) await this.store.update('inventory', String(inventory.id), { quantity: next, threshold, updatedBy: ctx.employeeId }, ctx);
      else await this.store.insert('inventory', { id: `inv_${productId}`, productId, quantity: next, threshold, updatedBy: ctx.employeeId }, ctx);
      const sold = details.type === 'Sale' ? -delta : details.type === 'Return' ? -delta : 0;
      const updated = await this.store.update('products', productId, {
        stock: next,
        ...(sold ? { sold30: Math.max(0, Number(product.sold30 || 0) + sold) } : {})
      }, ctx);
      const movement = await this.store.insert('stockMovements', {
        id: `mv_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
        productId,
        type: details.type,
        change: delta,
        balance: next,
        reason: details.reason,
        reference: details.reference || details.reason,
        by: ctx.employeeId,
        actorType: details.actorType || 'Employee',
        when: new Date().toISOString()
      }, ctx);
      return { product: updated!, movement };
    });
    // Alert once when stock crosses down to the threshold, not on every later sale.
    if (next <= threshold && current > threshold || (next === 0 && current > 0)) {
      await notifyPermission(this.store, ctx, 'inventory:adjust', {
        title: next === 0 ? `${String(product.name)} is out of stock` : `${String(product.name)} is at or below its threshold`,
        body: `${next} left. Threshold is ${threshold}.`,
        type: 'stock',
        go: '#/inventory'
      });
      emit(ctx, 'stock.threshold', { productId, name: product.name, quantity: next, threshold, supplier: product.supplier || '' });
    }
    return result;
  }

  async createProduct(ctx: Context, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sku = String(input.sku || '').trim();
    const name = String(input.name || '').trim();
    if (!sku) throw errors.badRequest('SKU is required');
    if (!name) throw errors.badRequest('Product name is required');
    const price = Number(input.price ?? 0);
    const cost = Number(input.cost ?? 0);
    const stock = Number(input.stock ?? 0);
    const threshold = Number(input.threshold ?? input.thr ?? 10);
    if (!Number.isFinite(price) || price < 0) throw errors.badRequest('Price must be zero or more');
    if (!Number.isFinite(cost) || cost < 0) throw errors.badRequest('Cost must be zero or more');
    if (!Number.isInteger(stock) || stock < 0) throw errors.badRequest('Opening stock must be a whole number of zero or more');
    if (!Number.isInteger(threshold) || threshold < 0) throw errors.badRequest('Low-stock alert must be a whole number of zero or more');
    const supplier = String(input.supplier || input.sup || '');
    if (supplier && !(await this.store.get('suppliers', supplier, ctx))) throw errors.badRequest('Choose an existing supplier');
    if (await this.store.find<Record<string, unknown>>('products', (p) => String(p.sku).toLowerCase() === sku.toLowerCase(), ctx)) throw errors.conflict('A product with this SKU already exists');
    const { stock: _s, sold30: _sold, thr: _t, sup: _sup, ...rest } = input;
    const product = await this.store.insert('products', {
      ...rest,
      id: String(input.id || `p_${randomUUID().replace(/-/g, '').slice(0, 8)}`),
      sku,
      name,
      cat: input.cat || input.category || 'General',
      supplier: supplier || null,
      price,
      cost,
      stock: 0,
      threshold,
      sold30: 0
    }, ctx);
    await this.store.insert('inventory', { id: `inv_${product.id}`, productId: product.id, quantity: 0, threshold, updatedBy: ctx.employeeId }, ctx);
    await recordAudit(this.store, ctx, { actorId: ctx.employeeId, actorType: 'Employee', action: 'Created product', resource: String(product.id), result: 'Success' });
    if (stock > 0) {
      const opened = await this.changeStock(ctx, String(product.id), stock, { type: 'Opening stock', reason: 'Opening stock' });
      return opened.product;
    }
    return product;
  }

  async adjust(ctx: Context, productId: string, delta: number, reason: string, type?: string): Promise<Record<string, unknown>> {
    return (await this.adjustWithMovement(ctx, productId, delta, reason, type)).product;
  }

  /** A manual adjustment always names its reason, and is recorded as a movement. */
  async adjustWithMovement(ctx: Context, productId: string, delta: number, reason: string, type?: string): Promise<{ product: Record<string, unknown>; movement: Record<string, unknown> }> {
    if (!String(reason || '').trim()) throw errors.badRequest('Give a reason or reference for the adjustment');
    const movementType = type && ['Received', 'Return', 'Damaged or lost', 'Stock count correction', 'Adjustment'].includes(type)
      ? type : delta > 0 ? 'Addition' : 'Deduction';
    const result = await this.changeStock(ctx, productId, delta, { type: movementType, reason });
    await recordAudit(this.store, ctx, { actorId: ctx.employeeId, actorType: 'Employee', action: 'Adjusted stock', resource: productId, result: 'Success', meta: { delta, reason, type: movementType } });
    return result;
  }
}

export class SalesModule {
  constructor(private store: Store, private inventory: InventoryModule) {}

  private async priceLines(ctx: Context, input: unknown): Promise<OrderLine[]> {
    const raw = input as [string, unknown][] | { productId: string; quantity: unknown }[] | undefined;
    if (!Array.isArray(raw) || !raw.length) throw errors.badRequest('Add at least one product to the order');
    const merged = new Map<string, number>();
    for (const line of raw) {
      const productId = String(Array.isArray(line) ? line[0] : line.productId);
      const quantity = Number(Array.isArray(line) ? line[1] : line.quantity);
      if (!Number.isInteger(quantity) || quantity <= 0) throw errors.badRequest('Each quantity must be a whole number greater than zero');
      merged.set(productId, (merged.get(productId) || 0) + quantity);
    }
    const lines: OrderLine[] = [];
    for (const [productId, quantity] of merged) {
      const product = await this.store.get<Record<string, unknown>>('products', productId, ctx);
      if (!product) throw errors.badRequest(`Product ${productId} was not found`);
      const unitPrice = Number(product.price || 0);
      lines.push({ productId, quantity, unitPrice, lineTotal: round2(unitPrice * quantity), name: String(product.name || productId) });
    }
    return lines;
  }

  private async shortages(ctx: Context, lines: { productId: string; quantity: number }[]): Promise<string[]> {
    const short: string[] = [];
    for (const line of lines) {
      const available = await this.inventory.available(ctx, line.productId);
      if (available < line.quantity) {
        const product = await this.store.get<Record<string, unknown>>('products', line.productId, ctx);
        short.push(`${String(product?.name || line.productId)} (${available} available, ${line.quantity} needed)`);
      }
    }
    return short;
  }

  /** Take stock out for every line. Runs inside the caller's transaction. */
  private async deductStock(ctx: Context, order: Record<string, unknown>, actorType = 'Employee'): Promise<void> {
    for (const line of orderLines(order)) {
      await this.inventory.changeStock(ctx, line.productId, -line.quantity, { type: 'Sale', reason: `Order ${String(order.id)}`, reference: String(order.id), actorType });
    }
  }

  private async returnStock(ctx: Context, order: Record<string, unknown>): Promise<void> {
    for (const line of orderLines(order)) {
      await this.inventory.changeStock(ctx, line.productId, line.quantity, { type: 'Return', reason: `Order ${String(order.id)} cancelled`, reference: String(order.id) });
    }
  }

  /** Lifetime value and order count are always recalculated from orders. */
  async recalculateCustomer(ctx: Context, customerId: string): Promise<void> {
    if (!customerId) return;
    const customer = await this.store.get<Record<string, unknown>>('customers', customerId, ctx);
    if (!customer) return;
    const orders = await this.store.list<Record<string, unknown>>('orders', (o) => (o.customer === customerId || o.customerId === customerId) && !['Cancelled', 'Draft'].includes(String(o.status)), ctx);
    const value = round2(orders.reduce((sum, order) => sum + Number(order.total || 0), 0));
    const latest = orders.map((o) => String(o.createdAt || '')).sort().pop();
    await this.store.update('customers', customerId, {
      value,
      orders: orders.length,
      ...(latest ? { lastOrderAt: latest, last: displayDate(latest.slice(0, 10)) } : {})
    }, ctx);
  }

  /**
   * Create an order with server-calculated totals (FR-06.5 to FR-06.7). A confirmed
   * order takes its stock immediately; when stock is short the order is placed on
   * hold instead. AI agents may only create drafts, which need a person to confirm.
   */
  async createOrder(ctx: Context, input: Record<string, unknown>, options: { draft?: boolean; agentId?: string } = {}): Promise<Record<string, unknown>> {
    const customerId = String(input.customer || input.customerId || '');
    const customer = await this.store.get<Record<string, unknown>>('customers', customerId, ctx);
    if (!customer) throw errors.badRequest('Choose an existing customer');
    const lines = await this.priceLines(ctx, input.items);
    const total = round2(lines.reduce((sum, line) => sum + line.lineTotal, 0));
    const draft = options.draft === true || input.status === 'Draft';
    const short = draft ? [] : await this.shortages(ctx, lines);
    const status = draft ? 'Draft' : short.length ? 'On hold' : 'Confirmed';
    const id = input.id ? String(input.id) : await nextSequence(this.store, ctx, 'orders', 'ORD', 10001);
    if (await this.store.get('orders', id, ctx)) throw errors.conflict('Order already exists');
    const by = options.agentId ? `agent:${options.agentId}` : ctx.employeeId;
    const now = new Date().toISOString();

    const order = await this.store.transaction(async () => {
      const created = await this.store.insert('orders', {
        id,
        customer: customerId,
        date: displayDate(now.slice(0, 10)),
        items: lines.map((line) => [line.productId, line.quantity]),
        lines,
        status,
        nextStatuses: ORDER_TRANSITIONS[status],
        pay: 'Unpaid',
        by,
        channel: input.channel || 'webchat',
        conversationId: input.conversationId || null,
        leadId: input.leadId || null,
        total,
        currency: input.currency || 'GHS',
        stockHeld: status === 'On hold',
        shortages: short,
        stockApplied: false,
        aiDraft: Boolean(options.agentId),
        history: [{ at: now, status, by }]
      }, ctx);
      for (const line of lines) {
        await this.store.insert('orderItems', { id: `${id}_${line.productId}`, orderId: id, ...line }, ctx);
      }
      if (status === 'Confirmed') {
        await this.deductStock(ctx, created, options.agentId ? 'AI agent' : 'Employee');
        return (await this.store.update('orders', id, { stockApplied: true }, ctx))!;
      }
      return created;
    });

    if (input.leadId) {
      const lead = await this.store.get<Record<string, unknown>>('leads', String(input.leadId), ctx);
      if (lead && !['Won', 'Lost'].includes(String(lead.stage))) {
        await this.store.update('leads', String(lead.id), { stage: 'Won', next: `Converted to ${id}`, orderId: id }, ctx);
      }
    }
    await this.recalculateCustomer(ctx, customerId);
    await recordAudit(this.store, ctx, {
      actorId: options.agentId || ctx.employeeId,
      actorType: options.agentId ? 'AI agent' : 'Employee',
      action: status === 'Draft' ? 'Prepared draft order' : 'Created order',
      resource: id,
      result: 'Success',
      meta: { total, items: lines.length, status }
    });
    if (status === 'On hold') {
      await notifyPermission(this.store, ctx, 'inventory:adjust', {
        title: `${id} is on hold for stock`,
        body: `Short: ${short.join('; ')}`.slice(0, 160),
        type: 'stock',
        go: `#/orders/o/${id}`
      });
    }
    emit(ctx, 'order.created', { orderId: id, customerId, total, status, held: status === 'On hold', channel: input.channel || 'webchat' });
    return order;
  }

  /** Move an order through its lifecycle, keeping stock and customer totals in step. */
  async updateStatus(ctx: Context, orderId: string, status: string, reason = ''): Promise<Record<string, unknown>> {
    const order = await this.store.get<Record<string, unknown>>('orders', orderId, ctx);
    if (!order) throw errors.notFound('Order not found');
    const from = String(order.status || 'Confirmed');
    const allowed = ORDER_TRANSITIONS[from] || [];
    if (!ORDER_TRANSITIONS[status]) throw errors.badRequest(`Unknown order status: ${status}`);
    if (!allowed.includes(status)) {
      throw errors.conflict(allowed.length
        ? `An order that is ${from.toLowerCase()} can only move to: ${allowed.join(', ').toLowerCase()}`
        : `An order that is ${from.toLowerCase()} cannot change status`);
    }
    if (status === 'Cancelled' && !String(reason || '').trim()) throw errors.badRequest('Give a reason for cancelling the order');
    if (status === 'Cancelled') {
      const invoices = await this.store.list<Record<string, unknown>>('invoices', (invoice) => invoice.order === orderId && invoice.status !== 'Cancelled' && Number(invoice.paid || 0) > 0, ctx);
      if (invoices.length) throw errors.conflict(`Payments are recorded against ${invoices.map((i) => i.id).join(', ')}. Record a refund before cancelling.`);
    }
    if (status === 'Confirmed' && !order.stockApplied) {
      const short = await this.shortages(ctx, orderLines(order));
      if (short.length) throw errors.conflict(`Not enough stock to confirm: ${short.join('; ')}`);
    }

    const history = Array.isArray(order.history) ? [...order.history] : [];
    history.push({ at: new Date().toISOString(), status, by: ctx.employeeId, ...(reason ? { reason } : {}) });
    const updated = await this.store.transaction(async () => {
      let stockApplied = Boolean(order.stockApplied);
      if (STOCK_HOLDING.has(status) && !stockApplied) {
        await this.deductStock(ctx, order);
        stockApplied = true;
      }
      if (status === 'Cancelled' && stockApplied) {
        await this.returnStock(ctx, order);
        stockApplied = false;
      }
      return this.store.update('orders', orderId, {
        status,
        nextStatuses: ORDER_TRANSITIONS[status],
        history,
        stockApplied,
        stockHeld: false,
        aiDraft: status === 'Confirmed' ? false : order.aiDraft,
        ...(status === 'Cancelled' ? { cancelReason: reason, cancelledAt: new Date().toISOString() } : {}),
        ...(status === 'Delivered' ? { deliveredAt: new Date().toISOString() } : {})
      }, ctx);
    });
    if (status === 'Cancelled') {
      const open = await this.store.list<Record<string, unknown>>('invoices', (invoice) => invoice.order === orderId && invoice.status !== 'Cancelled', ctx);
      for (const invoice of open) await this.store.update('invoices', String(invoice.id), { status: 'Cancelled' }, ctx);
    }
    await this.recalculateCustomer(ctx, String(order.customer || ''));
    await recordAudit(this.store, ctx, { actorId: ctx.employeeId, actorType: 'Employee', action: 'Changed order status', resource: orderId, result: 'Success', meta: { from, to: status, reason } });
    emit(ctx, 'order.status_changed', { orderId, status, from, total: order.total, customerId: order.customer });
    if (status === 'Delivered') {
      await this.store.insert('salesActivities', { id: `act_${randomUUID().slice(0, 8)}`, orderId, customer: order.customer, type: 'Fulfilment', summary: 'Order delivered', by: ctx.employeeId, at: new Date().toISOString() }, ctx);
    }
    return updated!;
  }

  /** Try to confirm orders that were held for stock after new stock arrives. */
  async releaseHeldOrders(ctx: Context, productId: string): Promise<string[]> {
    const held = await this.store.list<Record<string, unknown>>('orders', (o) => o.status === 'On hold' && orderLines(o).some((line) => line.productId === productId), ctx);
    const released: string[] = [];
    for (const order of held.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))) {
      if ((await this.shortages(ctx, orderLines(order))).length) continue;
      await this.updateStatus(ctx, String(order.id), 'Confirmed');
      released.push(String(order.id));
    }
    return released;
  }

  /** Record that an order's invoices were paid so the order shows its payment state. */
  async syncPaymentState(ctx: Context, orderId: string): Promise<void> {
    if (!orderId) return;
    const order = await this.store.get<Record<string, unknown>>('orders', orderId, ctx);
    if (!order) return;
    const invoices = await this.store.list<Record<string, unknown>>('invoices', (invoice) => invoice.order === orderId && invoice.status !== 'Cancelled', ctx);
    const paid = invoices.reduce((sum, invoice) => sum + Number(invoice.paid || 0), 0);
    const pay = paid <= 0 ? 'Unpaid' : paid >= Number(order.total || 0) - 0.005 ? 'Paid' : 'Partially paid';
    if (pay !== order.pay) await this.store.update('orders', orderId, { pay }, ctx);
  }

  /**
   * Reassign every reference from the duplicate customer to the kept customer,
   * merge sparse profile fields and recalculate order totals. Redaction and the
   * audit entry for both ids are handled by the calling route.
   */
  async mergeCustomers(ctx: Context, targetId: string, sourceId: string): Promise<{
    customer: Record<string, unknown>;
    reassigned: Record<string, number>;
  }> {
    if (targetId === sourceId) throw errors.badRequest('Choose a different customer to merge');
    const target = await this.store.get<Record<string, unknown>>('customers', targetId, ctx);
    if (!target) throw errors.notFound('Customer to keep was not found');
    const source = await this.store.get<Record<string, unknown>>('customers', sourceId, ctx);
    if (!source) throw errors.notFound('Customer to merge was not found');

    const reassigned: Record<string, number> = {};
    for (const { collection, fields } of MERGE_REFERENCES) {
      const records = await this.store.list<Record<string, unknown>>(collection, undefined, ctx);
      let count = 0;
      for (const record of records) {
        const patch: Record<string, unknown> = {};
        for (const field of fields) {
          if (record[field] === sourceId) patch[field] = targetId;
        }
        if (!Object.keys(patch).length) continue;
        await this.store.update(collection, String(record.id), patch, ctx);
        count++;
      }
      reassigned[collection] = count;
    }

    const patch: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(source)) {
      if (MERGE_SKIP_FIELDS.has(key) || isEmpty(value)) continue;
      if (key === 'tags') {
        const tags = Array.isArray(target.tags) ? [...target.tags as unknown[]] : [];
        for (const tag of Array.isArray(value) ? value : [value]) {
          if (!tags.some((existing) => String(existing) === String(tag))) tags.push(tag);
        }
        patch.tags = tags;
      } else if (isEmpty(target[key])) {
        patch[key] = value;
      }
    }

    const customer = await this.store.update('customers', targetId, patch, ctx);
    if (!customer) throw errors.notFound('Customer to keep was not found');
    await this.recalculateCustomer(ctx, targetId);
    return { customer: (await this.store.get<Record<string, unknown>>('customers', targetId, ctx))!, reassigned };
  }

}

/** Purchase requests (FR-07.10): prepared by people or the Inventory Agent,
 * decided by a manager, then received into stock. */
export class PurchasingModule {
  constructor(private store: Store, private inventory: InventoryModule, private sales: SalesModule) {}

  private parseLines(input: unknown): { productId: string; quantity: number }[] {
    if (!Array.isArray(input)) return [];
    return input.map((line) => Array.isArray(line)
      ? { productId: String(line[0]), quantity: Number(line[1]) }
      : { productId: String((line as Record<string, unknown>).productId || ''), quantity: Number((line as Record<string, unknown>).quantity) })
      .filter((line) => line.productId);
  }

  async create(ctx: Context, input: Record<string, unknown>, options: { agentId?: string; agentName?: string } = {}): Promise<Record<string, unknown>> {
    const supplierId = String(input.supplier || input.sup || '');
    const supplier = supplierId ? await this.store.get<Record<string, unknown>>('suppliers', supplierId, ctx) : null;
    if (!supplier) throw errors.badRequest('Choose an existing supplier');
    const lines = this.parseLines(input.lines);
    for (const line of lines) {
      if (!Number.isInteger(line.quantity) || line.quantity <= 0) throw errors.badRequest('Each quantity must be a whole number greater than zero');
      if (!(await this.store.get('products', line.productId, ctx))) throw errors.badRequest(`Product ${line.productId} was not found`);
    }
    let total = Number(input.total || 0);
    if (lines.length && !(total > 0)) {
      for (const line of lines) {
        const product = await this.store.get<Record<string, unknown>>('products', line.productId, ctx);
        total += Number(product?.cost || 0) * line.quantity;
      }
    }
    total = round2(total);
    const items = String(input.items || '').trim() || (await Promise.all(lines.map(async (line) => {
      const product = await this.store.get<Record<string, unknown>>('products', line.productId, ctx);
      return `${String(product?.name || line.productId)} x ${line.quantity}`;
    }))).join(', ');
    if (!items) throw errors.badRequest('List the items to purchase');
    if (!(total > 0)) throw errors.badRequest('Estimated total must be greater than zero');
    const id = await nextSequence(this.store, ctx, 'purchaseRequests', 'PR', 1001);
    const request = await this.store.insert('purchaseRequests', {
      id,
      supplier: supplierId,
      items,
      lines,
      total,
      status: 'Pending approval',
      requestedBy: options.agentId ? `agent:${options.agentId}` : ctx.employeeId,
      by: options.agentId ? (options.agentName || options.agentId) : await employeeName(this.store, ctx, ctx.employeeId),
      byType: options.agentId ? 'ai' : 'human',
      date: displayDate(new Date().toISOString().slice(0, 10)),
      note: String(input.note || '')
    }, ctx);
    await recordAudit(this.store, ctx, {
      actorId: options.agentId || ctx.employeeId,
      actorType: options.agentId ? 'AI agent' : 'Employee',
      action: 'Submitted purchase request',
      resource: id,
      result: 'Awaiting approval',
      meta: { supplier: supplierId, total }
    });
    await notifyPermission(this.store, ctx, 'purchaseRequests:approve', {
      title: `Purchase request ${id} needs a decision`,
      body: `${String(supplier.name)}: ${items}`.slice(0, 160),
      type: 'approval',
      go: '#/inventory/requests'
    }, options.agentId ? '' : ctx.employeeId);
    emit(ctx, 'purchase_request.created', { requestId: id, supplier: supplierId, total, status: 'Pending approval' });
    return request;
  }

  async decide(ctx: Context, id: string, approved: boolean, note = ''): Promise<Record<string, unknown>> {
    const request = await this.store.get<Record<string, unknown>>('purchaseRequests', id, ctx);
    if (!request) throw errors.notFound('Purchase request not found');
    if (request.status !== 'Pending approval') throw errors.conflict(`This request is already ${String(request.status).toLowerCase()}`);
    if (request.requestedBy === ctx.employeeId && ctx.role !== 'owner') throw errors.forbidden('Someone other than the requester must decide this request');
    if (!approved && !note.trim()) throw errors.badRequest('Give a reason when rejecting a request');
    const status = approved ? 'Approved' : 'Rejected';
    const updated = await this.store.update('purchaseRequests', id, { status, reviewedBy: ctx.employeeId, decidedAt: new Date().toISOString(), decisionNote: note }, ctx);
    await recordAudit(this.store, ctx, { actorId: ctx.employeeId, actorType: 'Employee', action: `${status} purchase request`, resource: id, result: 'Success', meta: { note } });
    const requester = String(request.requestedBy || '');
    if (requester && !requester.startsWith('agent:')) {
      await notifyEmployee(this.store, ctx, requester, { title: `Purchase request ${id} ${status.toLowerCase()}`, body: note || String(request.items || ''), type: 'approval', go: '#/inventory/requests' });
    }
    emit(ctx, 'purchase_request.decided', { requestId: id, status });
    return updated!;
  }

  /** Book the delivered goods into stock and release orders waiting for them. */
  async receive(ctx: Context, id: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const request = await this.store.get<Record<string, unknown>>('purchaseRequests', id, ctx);
    if (!request) throw errors.notFound('Purchase request not found');
    if (request.status !== 'Approved') throw errors.conflict('Only approved purchase requests can be received');
    const lines = this.parseLines(input.lines).length ? this.parseLines(input.lines) : this.parseLines(request.lines);
    if (!lines.length) throw errors.badRequest('Enter the products and quantities that arrived');
    for (const line of lines) {
      if (!Number.isInteger(line.quantity) || line.quantity <= 0) throw errors.badRequest('Each quantity must be a whole number greater than zero');
    }
    const updated = await this.store.transaction(async () => {
      for (const line of lines) {
        await this.inventory.changeStock(ctx, line.productId, line.quantity, { type: 'Received', reason: `Purchase request ${id}`, reference: id });
      }
      return this.store.update('purchaseRequests', id, { status: 'Received', receivedAt: new Date().toISOString(), receivedBy: ctx.employeeId, receivedLines: lines }, ctx);
    });
    await recordAudit(this.store, ctx, { actorId: ctx.employeeId, actorType: 'Employee', action: 'Received purchase request', resource: id, result: 'Success', meta: { lines } });
    const released: string[] = [];
    for (const line of lines) released.push(...await this.sales.releaseHeldOrders(ctx, line.productId));
    return { ...updated!, releasedOrders: released };
  }
}

export class FinanceModule {
  constructor(private store: Store, private sales: SalesModule) {}

  /**
   * Create an invoice (FR-08.1, FR-08.5). An invoice for an order always bills the
   * order's server-calculated total and an order can only have one open invoice.
   */
  async createInvoice(ctx: Context, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const today = await businessToday(this.store, ctx);
    let customerId = String(input.customer || input.cust || '');
    const orderId = String(input.order || '');
    let total = round2(Number(input.total ?? input.amount ?? 0));
    let items: Record<string, unknown>[] = [];
    if (orderId) {
      const order = await this.store.get<Record<string, unknown>>('orders', orderId, ctx);
      if (!order) throw errors.badRequest('Choose an existing order');
      if (['Cancelled', 'Draft'].includes(String(order.status))) throw errors.conflict(`A ${String(order.status).toLowerCase()} order cannot be invoiced`);
      if (customerId && order.customer !== customerId) throw errors.badRequest('The order belongs to a different customer');
      customerId = String(order.customer);
      const existing = await this.store.find<Record<string, unknown>>('invoices', (invoice) => invoice.order === orderId && invoice.status !== 'Cancelled', ctx);
      if (existing) throw errors.conflict(`Order ${orderId} is already invoiced on ${String(existing.id)}`);
      total = round2(Number(order.total || 0));
      const lines = Array.isArray(order.lines) ? order.lines as Record<string, unknown>[] : [];
      items = lines.map((line) => ({ description: String(line.name || line.productId), quantity: line.quantity, unitPrice: line.unitPrice, lineTotal: line.lineTotal }));
    }
    const customer = await this.store.get<Record<string, unknown>>('customers', customerId, ctx);
    if (!customer) throw errors.badRequest('Choose an existing customer');
    if (!Number.isFinite(total) || total <= 0) throw errors.badRequest('Invoice total must be greater than zero');
    const dueDate = input.due ? parseDueDate(input.due, today) : addDays(today, 14);
    if (!dueDate) throw errors.badRequest('Enter the due date as a date, for example 2026-12-31');
    if (dueDate < today) throw errors.badRequest('The due date cannot be in the past');
    const id = input.id ? String(input.id) : await nextSequence(this.store, ctx, 'invoices', 'INV', 1001);
    if (await this.store.get('invoices', id, ctx)) throw errors.conflict('Invoice already exists');
    if (!items.length) items = [{ description: String(input.description || `Invoice ${id}`), quantity: 1, unitPrice: total, lineTotal: total }];
    const invoice = await this.store.transaction(async () => {
      const created = await this.store.insert('invoices', {
        id,
        customer: customerId,
        order: orderId || null,
        total,
        paid: 0,
        status: 'Unpaid',
        issued: displayDate(today),
        issuedDate: today,
        due: displayDate(dueDate),
        dueDate,
        history: [{ at: new Date().toISOString(), action: 'Invoice created', by: ctx.employeeId }]
      }, ctx);
      for (const [index, item] of items.entries()) {
        await this.store.insert('invoiceItems', { id: `${id}_item_${index + 1}`, invoiceId: id, ...item }, ctx);
      }
      return created;
    });
    await recordAudit(this.store, ctx, { actorId: ctx.employeeId, actorType: 'Employee', action: 'Created invoice', resource: id, result: 'Success', meta: { total, orderId } });
    emit(ctx, 'invoice.created', { invoiceId: id, customerId, total, status: 'Unpaid', orderId: orderId || null });
    return invoice;
  }

  /**
   * Record a payment (FR-08.3). Manually recorded payments stay unverified;
   * only a trusted provider callback may create a verified payment (FR-08.11).
   */
  async recordPayment(ctx: Context, input: Record<string, unknown>, verified = false, provider = ''): Promise<Record<string, unknown>> {
    const today = await businessToday(this.store, ctx);
    const invoiceId = String(input.invoice || '');
    const invoice = await this.store.get<Record<string, unknown>>('invoices', invoiceId, ctx);
    if (!invoice) throw errors.badRequest('Choose an existing invoice');
    if (invoice.status === 'Cancelled') throw errors.conflict('Payments cannot be recorded against a cancelled invoice');
    const amount = round2(Number(input.amount || 0));
    if (!(amount > 0)) throw errors.badRequest('Payment amount must be greater than zero');
    const balance = round2(Number(invoice.total || 0) - Number(invoice.paid || 0));
    if (!verified && balance <= 0) throw errors.conflict('This invoice is already fully paid');
    if (!verified && amount > balance + 0.005) throw errors.badRequest(`The amount is more than the outstanding balance of ${balance.toFixed(2)}`);
    const paidOn = input.date ? parseDueDate(input.date, today) : today;
    if (!paidOn) throw errors.badRequest('Enter the date the payment was received');
    if (paidOn > today) throw errors.badRequest('The payment date cannot be in the future');
    const reference = String(input.reference || input.ref || '').trim();
    if (!verified && !reference) throw errors.badRequest('Enter a reference such as a slip, receipt or transaction ID');
    const id = String(input.id || `PAY-${randomUUID().replace(/-/g, '').slice(0, 6).toUpperCase()}`);
    const payment = await this.store.transaction(async () => {
      const created = await this.store.insert('payments', {
        id,
        type: 'payment',
        invoice: invoiceId,
        customer: invoice.customer,
        amount,
        method: String(input.method || (verified ? provider : 'Manual')),
        reference,
        status: verified ? 'Verified' : 'Recorded (unverified)',
        verified,
        verifiedBy: verified ? provider : null,
        verifiedAt: verified ? new Date().toISOString() : null,
        recordedBy: verified ? null : ctx.employeeId,
        paidOn,
        at: new Date().toISOString()
      }, ctx);
      const paid = round2(Number(invoice.paid || 0) + amount);
      const next = { ...invoice, paid };
      await this.store.update('invoices', invoiceId, {
        paid,
        status: invoiceStatus(next, today),
        overpaid: paid > Number(invoice.total || 0) + 0.005 ? round2(paid - Number(invoice.total || 0)) : 0,
        history: [...(Array.isArray(invoice.history) ? invoice.history : []), { at: new Date().toISOString(), action: verified ? `Payment ${id} verified by ${provider}` : `Manual payment ${id} recorded`, by: ctx.employeeId, amount }]
      }, ctx);
      return created;
    });
    await this.sales.syncPaymentState(ctx, String(invoice.order || ''));
    await recordAudit(this.store, ctx, {
      actorId: verified ? provider : ctx.employeeId,
      actorType: verified ? 'Integration' : 'Employee',
      action: verified ? 'Verified payment' : 'Recorded manual payment',
      resource: id,
      result: 'Success',
      meta: { amount, invoiceId }
    });
    emit(ctx, 'payment.status_changed', { paymentId: id, invoiceId, verified, status: verified ? 'Verified' : 'Recorded', amount, customerId: invoice.customer });
    return payment;
  }

  /**
   * Mark a manually recorded payment as verified once the business has matched
   * it to a provider settlement. The provider must be a connected payment
   * integration, so the record always names an authoritative source.
   */
  async verifyPayment(ctx: Context, paymentId: string, provider: string, providerReference: string): Promise<Record<string, unknown>> {
    const payment = await this.store.get<Record<string, unknown>>('payments', paymentId, ctx);
    if (!payment) throw errors.notFound('Payment not found');
    if (payment.status === 'Verified') throw errors.conflict('This payment is already verified');
    if (payment.type === 'refund') throw errors.conflict('Refunds are confirmed by the payment provider');
    const integration = await this.store.get<Record<string, unknown>>('integrations', provider, ctx);
    if (!integration || integration.cat !== 'Payments') throw errors.badRequest('Choose a payment provider integration');
    if (integration.status !== 'connected') throw errors.conflict(`Connect ${String(integration.name || provider)} before verifying payments against it`);
    if (!providerReference.trim()) throw errors.badRequest('Enter the provider transaction reference');
    const updated = await this.store.update('payments', paymentId, {
      status: 'Verified', verified: true, verifiedBy: provider, providerReference, verifiedAt: new Date().toISOString(), confirmedBy: ctx.employeeId
    }, ctx);
    await recordAudit(this.store, ctx, { actorId: ctx.employeeId, actorType: 'Employee', action: `Matched payment to ${provider} settlement`, resource: paymentId, result: 'Success', meta: { providerReference } });
    emit(ctx, 'payment.status_changed', { paymentId, invoiceId: payment.invoice, verified: true, status: 'Verified', amount: payment.amount, customerId: payment.customer });
    return updated!;
  }

  /** Record an approved refund. It stays pending until the provider confirms it. */
  async recordRefund(ctx: Context, input: Record<string, unknown>, approvalId: string): Promise<Record<string, unknown>> {
    const amount = round2(Number(input.amount || 0));
    if (!(amount > 0)) throw errors.badRequest('Refund amount must be greater than zero');
    const orderId = String(input.orderId || input.order || '');
    const order = orderId ? await this.store.get<Record<string, unknown>>('orders', orderId, ctx) : null;
    if (orderId && !order) throw errors.badRequest(`Order ${orderId} was not found`);
    if (order && amount > Number(order.total || 0) + 0.005) throw errors.badRequest('A refund cannot be larger than the order total');
    const id = `RFD-${randomUUID().replace(/-/g, '').slice(0, 6).toUpperCase()}`;
    const refund = await this.store.insert('payments', {
      id,
      type: 'refund',
      invoice: input.invoice || null,
      order: orderId || null,
      customer: order?.customer || input.customer || input.customerId || null,
      amount,
      method: 'Refund',
      reference: approvalId,
      status: 'Refund pending provider',
      verified: false,
      verifiedBy: null,
      recordedBy: ctx.employeeId,
      approvalId,
      reason: String(input.reason || ''),
      at: new Date().toISOString()
    }, ctx);
    await recordAudit(this.store, ctx, { actorId: ctx.employeeId, actorType: 'Employee', action: 'Recorded approved refund', resource: id, result: 'Success', approvalId, meta: { amount, orderId } });
    return refund;
  }

  /** Daily pass: mark unpaid invoices past their due date as overdue. */
  async markOverdue(ctx: Context): Promise<string[]> {
    const today = await businessToday(this.store, ctx);
    const invoices = await this.store.list<Record<string, unknown>>('invoices', (invoice) => !['Paid', 'Cancelled', 'Overdue'].includes(String(invoice.status)), ctx);
    const changed: string[] = [];
    for (const invoice of invoices) {
      if (invoiceStatus(invoice, today) !== 'Overdue') continue;
      await this.store.update('invoices', String(invoice.id), { status: 'Overdue', overdueSince: today }, ctx);
      changed.push(String(invoice.id));
      const balance = round2(Number(invoice.total || 0) - Number(invoice.paid || 0));
      await notifyPermission(this.store, ctx, 'finance:update', { title: `Invoice ${String(invoice.id)} is overdue`, body: `Balance ${balance.toFixed(2)} was due ${String(invoice.due || '')}.`, type: 'invoice', go: `#/finance/invoices/${String(invoice.id)}` });
      emit(ctx, 'invoice.overdue', { invoiceId: invoice.id, customerId: invoice.customer, status: 'Overdue', total: invoice.total, balance });
    }
    return changed;
  }

  /** Send an invoice reminder through a channel adapter and record the delivery trail. */
  async sendReminder(ctx: Context, invoiceId: string, channel: string, message: string): Promise<{
    providerResult: { providerMessageId: string; status: string };
    invoice: Record<string, unknown>;
  }> {
    const invoice = await this.store.get<Record<string, unknown>>('invoices', invoiceId, ctx);
    if (!invoice) throw errors.notFound('Invoice not found');
    if (['Paid', 'Cancelled'].includes(String(invoice.status))) throw errors.conflict(`A ${String(invoice.status).toLowerCase()} invoice does not need a reminder`);
    const customer = await this.store.get<Record<string, unknown>>('customers', String(invoice.customer || ''), ctx);
    if (!customer) throw errors.notFound('Invoice customer not found');
    const deliveryChannel = String(channel || 'email');
    const to = deliveryChannel === 'email' ? String(customer.email || '') : String(customer.phone || '');
    if (!to) throw errors.badRequest(`${String(customer.name)} has no ${deliveryChannel === 'email' ? 'email address' : 'phone number'} on record`);
    const providerResult = await getAdapter(deliveryChannel).send({ to, text: message });

    const history = Array.isArray(invoice.history) ? [...invoice.history] : [];
    history.push({ at: new Date().toISOString(), action: `Reminder sent via ${deliveryChannel}`, by: ctx.employeeId, channel: deliveryChannel, message });
    const updated = await this.store.update('invoices', invoiceId, { history, lastReminderAt: new Date().toISOString() }, ctx);
    const owner = (await this.store.list<Record<string, unknown>>('employees', (employee) => employee.role === 'owner', ctx))[0];
    await notifyEmployee(this.store, ctx, owner ? String(owner.id) : ctx.employeeId, {
      title: `Invoice reminder sent for ${invoiceId}`,
      body: message.slice(0, 140),
      type: 'invoice',
      go: `#/finance/invoices/${invoiceId}`
    });
    await recordAudit(this.store, ctx, {
      actorId: ctx.employeeId,
      actorType: 'Employee',
      action: 'Sent invoice reminder',
      resource: invoiceId,
      result: 'Success',
      meta: { channel: deliveryChannel, customerId: String(customer.id), providerMessageId: providerResult.providerMessageId }
    });
    emit(ctx, 'invoice.reminder_sent', { invoiceId, channel: deliveryChannel });
    return { providerResult, invoice: updated! };
  }

  /**
   * Record an expense (FR-08.2). Expenses above the workspace approval threshold
   * wait for the owner or an administrator in the approvals queue.
   */
  async createExpense(ctx: Context, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const today = await businessToday(this.store, ctx);
    const amount = round2(Number(input.amount ?? input.amt ?? 0));
    if (!(amount > 0)) throw errors.badRequest('Expense amount must be greater than zero');
    const category = String(input.category || input.cat || '').trim();
    if (!category) throw errors.badRequest('Choose an expense category');
    const description = String(input.description || input.desc || '').trim();
    if (!description) throw errors.badRequest('Describe the expense');
    const date = input.date ? parseDueDate(input.date, today) : today;
    if (!date) throw errors.badRequest('Enter the date of the expense');
    if (date > today) throw errors.badRequest('The expense date cannot be in the future');
    const business = await this.store.get<Record<string, unknown>>('businesses', ctx.businessId, ctx);
    const threshold = Number(business?.expenseApprovalThreshold ?? 1000);
    const needsApproval = amount > threshold && ctx.role !== 'owner';
    const id = String(input.id || await nextSequence(this.store, ctx, 'expenses', 'EXP', 1001));
    const expense = await this.store.insert('expenses', {
      id,
      category,
      cat: category,
      description,
      desc: description,
      amount,
      date,
      receiptFileId: input.receiptFileId || null,
      by: ctx.employeeId,
      status: needsApproval ? 'Pending approval' : 'Approved'
    }, ctx);
    if (needsApproval) {
      const approval = await createApproval(this.store, ctx, {
        type: 'Expense',
        requester: await employeeName(this.store, ctx, ctx.employeeId),
        requesterType: 'Employee',
        requesterId: ctx.employeeId,
        action: `Approve ${category.toLowerCase()} expense of ${amount.toLocaleString('en-GH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
        resource: id,
        reason: description,
        risk: amount > threshold * 5 ? 'High' : 'Medium'
      });
      await this.store.update('expenses', id, { approvalId: approval.id }, ctx);
    }
    await recordAudit(this.store, ctx, { actorId: ctx.employeeId, actorType: 'Employee', action: 'Recorded expense', resource: id, result: needsApproval ? 'Awaiting approval' : 'Success', meta: { amount, threshold } });
    return (await this.store.get('expenses', id, ctx))!;
  }

  async decideExpense(ctx: Context, expenseId: string, approved: boolean): Promise<string> {
    const expense = await this.store.get<Record<string, unknown>>('expenses', expenseId, ctx);
    if (!expense) throw errors.notFound('Expense not found');
    if (expense.status !== 'Pending approval') throw errors.conflict('This expense has already been decided');
    await this.store.update('expenses', expenseId, { status: approved ? 'Approved' : 'Rejected', decidedBy: ctx.employeeId }, ctx);
    return approved ? `Expense ${expenseId} approved` : `Expense ${expenseId} rejected`;
  }
}
