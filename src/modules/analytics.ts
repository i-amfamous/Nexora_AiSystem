import type { Context } from '../core/types.js';
import type { Store } from '../core/store.js';
import type { CollectionName } from '../core/types.js';
import type { AIOrchestrator } from '../core/ai/orchestrator.js';
import { errors } from '../core/errors.js';
import { recordAudit } from '../core/audit.js';
import { hasPermission, type Permission } from '../core/rbac.js';
import { addDays, todayIn } from '../core/dates.js';

/** Days covered by each reporting range used in the UI. */
export const RANGE_DAYS: Record<string, number> = { today: 1, '7d': 7, '30d': 30, '90d': 90, q: 90, y: 365 };

const EXCLUDED_ORDER_STATUSES = new Set(['Cancelled', 'Draft']);
const DONE = ['Done', 'Completed'];

function rangeDays(range: string): number {
  return RANGE_DAYS[range] || 30;
}

export interface Series {
  days: string[];
  sales: number[];
  previousSales: number[];
  orders: number[];
  conversations: number[];
  aiHandled: number[];
  salesByChannel: [string, number][];
}

/**
 * Business analytics (FR-12). Every figure is calculated from the workspace's
 * own records at request time, so dashboards stay accurate for new workspaces
 * and nothing depends on stored, pre-computed statistics.
 */
export class AnalyticsModule {
  constructor(private store: Store, private ai: AIOrchestrator) {}

  private async zone(ctx: Context): Promise<string> {
    const business = await this.store.get<Record<string, unknown>>('businesses', ctx.businessId, ctx);
    return String(business?.timezone || 'UTC');
  }

  /** Daily series for the last `days` days plus the same-length previous period. */
  async series(ctx: Context, days = 30): Promise<Series> {
    const zone = await this.zone(ctx);
    const today = todayIn(zone);
    const first = addDays(today, -(days - 1));
    const previousFirst = addDays(first, -days);
    const keys = Array.from({ length: days }, (_, index) => addDays(first, index));
    const dayOf = (iso: unknown) => {
      const value = String(iso || '');
      if (!value) return '';
      const parsed = new Date(value);
      return Number.isNaN(parsed.getTime()) ? value.slice(0, 10) : todayIn(zone, parsed);
    };
    const [orders, messages, channels] = await Promise.all([
      this.store.list<Record<string, unknown>>('orders', (o) => !EXCLUDED_ORDER_STATUSES.has(String(o.status)), ctx),
      this.store.list<Record<string, unknown>>('messages', undefined, ctx),
      this.store.list<Record<string, unknown>>('communicationChannels', undefined, ctx)
    ]);
    const sales = new Array(days).fill(0);
    const previousSales = new Array(days).fill(0);
    const orderCounts = new Array(days).fill(0);
    const byChannel = new Map<string, number>();
    for (const order of orders) {
      const day = dayOf(order.createdAt);
      const total = Number(order.total || 0);
      if (day >= first && day <= today) {
        const index = keys.indexOf(day);
        if (index >= 0) { sales[index] += total; orderCounts[index]++; }
        const channel = String(order.channel || 'other');
        byChannel.set(channel, (byChannel.get(channel) || 0) + total);
      } else if (day >= previousFirst && day < first) {
        const index = keys.indexOf(addDays(day, days));
        if (index >= 0) previousSales[index] += total;
      }
    }
    const inbound = keys.map(() => new Set<string>());
    const automated = keys.map(() => new Set<string>());
    for (const message of messages) {
      const day = dayOf(message.at && String(message.at).length > 8 ? message.at : message.createdAt);
      const index = keys.indexOf(day);
      if (index < 0) continue;
      const direction = String(message.dir || message.direction || '');
      if (direction === 'in') inbound[index].add(String(message.conversationId));
      if (direction === 'out' && String(message.sentBy || '').startsWith('agent:')) automated[index].add(String(message.conversationId));
    }
    const channelName = (key: string) => String(channels.find((channel) => channel.id === key)?.name || key);
    return {
      days: keys,
      sales: sales.map((value) => Math.round(value * 100) / 100),
      previousSales: previousSales.map((value) => Math.round(value * 100) / 100),
      orders: orderCounts,
      conversations: inbound.map((set) => set.size),
      aiHandled: automated.map((set) => set.size),
      salesByChannel: [...byChannel.entries()].map(([key, value]) => [channelName(key), Math.round(value * 100) / 100] as [string, number]).sort((a, b) => b[1] - a[1])
    };
  }

  private inRange(value: unknown, from: string, zoneToday: string): boolean {
    const day = String(value || '').slice(0, 10);
    return Boolean(day) && day >= from && day <= zoneToday;
  }

  async overview(ctx: Context, range = '30d'): Promise<Record<string, unknown>> {
    const days = rangeDays(range);
    const zone = await this.zone(ctx);
    const today = todayIn(zone);
    const from = addDays(today, -(days - 1));
    const series = await this.series(ctx, Math.min(days, 366));
    const [orders, invoices, expenses, products, conversations, tasks, workflows, agents, executions] = await Promise.all([
      this.store.list<Record<string, unknown>>('orders', undefined, ctx),
      this.store.list<Record<string, unknown>>('invoices', (invoice) => invoice.status !== 'Cancelled', ctx),
      this.store.list<Record<string, unknown>>('expenses', (expense) => expense.status !== 'Rejected', ctx),
      this.store.list<Record<string, unknown>>('products', undefined, ctx),
      this.store.list<Record<string, unknown>>('conversations', undefined, ctx),
      this.store.list<Record<string, unknown>>('tasks', undefined, ctx),
      this.store.list<Record<string, unknown>>('workflows', undefined, ctx),
      this.store.list<Record<string, unknown>>('agents', undefined, ctx),
      this.store.list<Record<string, unknown>>('agentExecutions', (e) => this.inRange(e.createdAt, from, today), ctx)
    ]);
    const current = series.sales.reduce((a, b) => a + b, 0);
    const previous = series.previousSales.reduce((a, b) => a + b, 0);
    const ordersInRange = orders.filter((order) => !EXCLUDED_ORDER_STATUSES.has(String(order.status)) && this.inRange(order.createdAt, from, today));
    const outstanding = invoices.reduce((sum, invoice) => sum + Math.max(0, Number(invoice.total || 0) - Number(invoice.paid || 0)), 0);
    const overdue = invoices.filter((invoice) => invoice.status === 'Overdue').reduce((sum, invoice) => sum + Math.max(0, Number(invoice.total || 0) - Number(invoice.paid || 0)), 0);
    const expensesInRange = expenses.filter((expense) => this.inRange(expense.date || expense.createdAt, from, today));
    return {
      range,
      from,
      to: today,
      totalSales: Math.round(current * 100) / 100,
      previousSales: Math.round(previous * 100) / 100,
      salesChange: previous ? ((current - previous) / previous) * 100 : null,
      orders: ordersInRange.length,
      outstandingInvoices: Math.round(outstanding * 100) / 100,
      overdueInvoices: Math.round(overdue * 100) / 100,
      totalExpenses: Math.round(expensesInRange.reduce((sum, expense) => sum + Number(expense.amount || 0), 0) * 100) / 100,
      lowStock: products.filter((product) => Number(product.stock ?? 0) <= Number(product.threshold ?? 0)).length,
      unansweredConversations: conversations.filter((conversation) => conversation.status !== 'Resolved' && conversation.unread === true).length,
      taskCompletion: tasks.length ? Math.round((tasks.filter((task) => DONE.includes(String(task.status))).length / tasks.length) * 100) : 0,
      activeAgents: agents.filter((agent) => agent.enabled === true).length,
      agentExecutions: executions.length,
      workflows: workflows.length,
      conversationVolume: series.conversations,
      aiHandled: series.aiHandled,
      salesSeries: series.sales,
      previousSalesSeries: series.previousSales,
      days: series.days,
      sources: { orders: ordersInRange.length, invoices: invoices.length, expenses: expensesInRange.length, products: products.length, conversations: conversations.length }
    };
  }

  async sales(ctx: Context, range = '30d'): Promise<Record<string, unknown>> {
    const overview = await this.overview(ctx, range);
    const series = await this.series(ctx, rangeDays(range));
    const leads = await this.store.list<Record<string, unknown>>('leads', undefined, ctx);
    const open = leads.filter((lead) => !['Won', 'Lost'].includes(String(lead.stage)));
    return {
      range,
      totalSales: overview.totalSales,
      salesChange: overview.salesChange,
      salesSeries: overview.salesSeries,
      byChannel: series.salesByChannel,
      leadCount: open.length,
      leadValue: open.reduce((sum, lead) => sum + Number(lead.value || 0), 0),
      won: leads.filter((lead) => lead.stage === 'Won').length,
      lost: leads.filter((lead) => lead.stage === 'Lost').length,
      sources: overview.sources
    };
  }

  async inventory(ctx: Context): Promise<Record<string, unknown>> {
    const products = await this.store.list<Record<string, unknown>>('products', undefined, ctx);
    const movements = await this.store.list<Record<string, unknown>>('stockMovements', undefined, ctx);
    const requests = await this.store.list<Record<string, unknown>>('purchaseRequests', undefined, ctx);
    return {
      productCount: products.length,
      stockValue: products.reduce((sum, product) => sum + Number(product.cost || 0) * Number(product.stock || 0), 0),
      lowStock: products.filter((product) => Number(product.stock ?? 0) <= Number(product.threshold ?? 0)).map((product) => ({ id: product.id, name: product.name, stock: product.stock, threshold: product.threshold })),
      movements: movements.length,
      purchaseRequests: requests.length,
      pendingPurchaseRequests: requests.filter((request) => request.status === 'Pending approval').length,
      sources: { products: products.length, movements: movements.length }
    };
  }

  async finance(ctx: Context, range = '30d'): Promise<Record<string, unknown>> {
    const overview = await this.overview(ctx, range);
    const payments = await this.store.list<Record<string, unknown>>('payments', (payment) => payment.type !== 'refund', ctx);
    const refunds = await this.store.list<Record<string, unknown>>('payments', (payment) => payment.type === 'refund', ctx);
    return {
      range,
      outstanding: overview.outstandingInvoices,
      overdue: overview.overdueInvoices,
      expenses: overview.totalExpenses,
      payments: payments.length,
      received: payments.reduce((sum, payment) => sum + Number(payment.amount || 0), 0),
      verifiedPayments: payments.filter((payment) => payment.status === 'Verified').length,
      unverifiedPayments: payments.filter((payment) => payment.status !== 'Verified').length,
      pendingRefunds: refunds.filter((refund) => refund.status !== 'Verified').length,
      sources: overview.sources
    };
  }

  async communications(ctx: Context, range = '30d'): Promise<Record<string, unknown>> {
    const overview = await this.overview(ctx, range);
    const conversations = await this.store.list<Record<string, unknown>>('conversations', undefined, ctx);
    const messages = await this.store.list<Record<string, unknown>>('messages', undefined, ctx);
    const byChannel: Record<string, number> = {};
    for (const conversation of conversations) {
      const channel = String(conversation.channel || 'unknown');
      byChannel[channel] = (byChannel[channel] || 0) + 1;
    }
    return {
      range,
      conversations: conversations.length,
      messages: messages.filter((message) => message.dir !== 'event').length,
      unanswered: overview.unansweredConversations,
      escalated: conversations.filter((conversation) => conversation.escalated === true).length,
      byChannel,
      volume: overview.conversationVolume,
      aiHandled: overview.aiHandled,
      sources: { conversations: conversations.length, messages: messages.length }
    };
  }

  async people(ctx: Context): Promise<Record<string, unknown>> {
    const employees = await this.store.list<Record<string, unknown>>('employees', undefined, ctx);
    const tasks = await this.store.list<Record<string, unknown>>('tasks', undefined, ctx);
    return {
      employees: employees.length,
      active: employees.filter((employee) => employee.status === 'active').length,
      tasks: tasks.length,
      overdueTasks: tasks.filter((task) => task.overdue === true && !DONE.includes(String(task.status))).length,
      byEmployee: employees.map((employee) => ({
        id: employee.id,
        name: employee.name,
        open: tasks.filter((task) => task.who === employee.id && !DONE.includes(String(task.status))).length,
        done: tasks.filter((task) => task.who === employee.id && DONE.includes(String(task.status))).length
      }))
    };
  }

  async automation(ctx: Context): Promise<Record<string, unknown>> {
    const workflows = await this.store.list<Record<string, unknown>>('workflows', undefined, ctx);
    const executions = await this.store.list<Record<string, unknown>>('workflowExecutions', undefined, ctx);
    const agents = await this.store.list<Record<string, unknown>>('agents', undefined, ctx);
    const agentExecutions = await this.store.list<Record<string, unknown>>('agentExecutions', undefined, ctx);
    return {
      workflows: workflows.length,
      workflowExecutions: executions.length,
      failedWorkflows: executions.filter((execution) => execution.result === 'Failed').length,
      agents: agents.length,
      agentExecutions: agentExecutions.length,
      agentApprovals: agentExecutions.filter((execution) => execution.status === 'Awaiting approval').length,
      agentEscalations: agentExecutions.filter((execution) => execution.escalated === true || execution.status === 'Escalated').length,
      sources: { workflows: workflows.length, executions: executions.length, agentExecutions: agentExecutions.length }
    };
  }

  async summary(ctx: Context, range = '30d'): Promise<Record<string, unknown>> {
    const overview = await this.overview(ctx, range);
    const analyst = await this.store.get<Record<string, unknown>>('agents', 'analyst', ctx);
    if (!analyst?.enabled) {
      return { status: 'Agent off', response: 'Turn on the Business Analyst agent to generate written summaries. The figures below are calculated from your records.', figures: overview, traceableTo: overview.sources };
    }
    const result = await this.ai.run(ctx, 'analyst', {
      prompt: `Summarise business performance for ${range === 'today' ? 'today' : `the last ${rangeDays(range)} days`}. Report only these recorded figures: sales ${overview.totalSales}, orders ${overview.orders}, outstanding ${overview.outstandingInvoices}, low stock ${overview.lowStock}, unanswered ${overview.unansweredConversations}.`,
      reason: 'Analytics summary requested by an authorised user'
    });
    return { ...result, figures: overview, traceableTo: overview.sources };
  }

  /** Authoritative CSV export built from tenant-scoped records. */
  async exportDataset(ctx: Context, dataset: string): Promise<{ filename: string; contentType: string; body: string }> {
    type Field = [key: string, label: string];
    const specs: Record<string, { collection: CollectionName; fields: Field[] }> = {
      sales: { collection: 'orders', fields: [['id', 'Order ID'], ['customer', 'Customer'], ['channel', 'Channel'], ['total', 'Total'], ['status', 'Status'], ['date', 'Date'], ['by', 'Responsible']] },
      orders: { collection: 'orders', fields: [['id', 'Order ID'], ['customer', 'Customer'], ['channel', 'Channel'], ['total', 'Total'], ['status', 'Status'], ['date', 'Date'], ['by', 'Responsible']] },
      customers: { collection: 'customers', fields: [['id', 'Customer ID'], ['name', 'Name'], ['company', 'Company'], ['phone', 'Phone'], ['email', 'Email'], ['city', 'City'], ['tags', 'Tags'], ['value', 'Value'], ['orders', 'Orders'], ['last', 'Last activity']] },
      leads: { collection: 'leads', fields: [['id', 'Lead ID'], ['name', 'Name'], ['company', 'Company'], ['stage', 'Stage'], ['value', 'Value'], ['owner', 'Owner'], ['next', 'Next follow-up']] },
      products: { collection: 'products', fields: [['id', 'Product ID'], ['sku', 'SKU'], ['name', 'Name'], ['cat', 'Category'], ['price', 'Price'], ['cost', 'Cost'], ['stock', 'Stock'], ['threshold', 'Low-stock threshold'], ['supplier', 'Supplier']] },
      inventory: { collection: 'products', fields: [['id', 'Product ID'], ['sku', 'SKU'], ['name', 'Name'], ['stock', 'Stock'], ['threshold', 'Low-stock threshold'], ['supplier', 'Supplier']] },
      stockMovements: { collection: 'stockMovements', fields: [['id', 'Movement ID'], ['productId', 'Product'], ['type', 'Type'], ['change', 'Change'], ['balance', 'Balance'], ['reason', 'Reason'], ['when', 'Date'], ['by', 'By']] },
      invoices: { collection: 'invoices', fields: [['id', 'Invoice ID'], ['customer', 'Customer'], ['order', 'Order'], ['total', 'Total'], ['status', 'Status'], ['due', 'Due date'], ['paid', 'Paid']] },
      payments: { collection: 'payments', fields: [['id', 'Payment ID'], ['type', 'Type'], ['invoice', 'Invoice'], ['amount', 'Amount'], ['method', 'Method'], ['reference', 'Reference'], ['paidOn', 'Date'], ['status', 'Verification']] },
      expenses: { collection: 'expenses', fields: [['id', 'Expense ID'], ['category', 'Category'], ['amount', 'Amount'], ['date', 'Date'], ['description', 'Description'], ['status', 'Status'], ['by', 'By']] },
      finance: { collection: 'invoices', fields: [['id', 'Invoice ID'], ['customer', 'Customer'], ['total', 'Total'], ['status', 'Status'], ['due', 'Due date']] },
      conversations: { collection: 'conversations', fields: [['id', 'Conversation ID'], ['customer', 'Customer'], ['channel', 'Channel'], ['subject', 'Subject'], ['status', 'Status'], ['priority', 'Priority'], ['category', 'Category'], ['assignee', 'Assignee'], ['mode', 'Mode']] },
      messages: { collection: 'messages', fields: [['id', 'Message ID'], ['conversationId', 'Conversation'], ['channel', 'Channel'], ['direction', 'Direction'], ['text', 'Text'], ['status', 'Status'], ['createdAt', 'Created']] },
      tasks: { collection: 'tasks', fields: [['id', 'Task ID'], ['title', 'Title'], ['who', 'Assignee'], ['dueDate', 'Due'], ['priority', 'Priority'], ['status', 'Status'], ['overdue', 'Overdue']] },
      employees: { collection: 'employees', fields: [['id', 'Employee ID'], ['name', 'Name'], ['email', 'Email'], ['role', 'Role'], ['dept', 'Department'], ['status', 'Status']] },
      workflows: { collection: 'workflows', fields: [['id', 'Workflow ID'], ['name', 'Name'], ['active', 'Active'], ['conditions', 'Conditions'], ['actions', 'Actions']] },
      workflowExecutions: { collection: 'workflowExecutions', fields: [['id', 'Execution ID'], ['workflowId', 'Workflow'], ['trigger', 'Trigger'], ['result', 'Result'], ['when', 'When'], ['detail', 'Detail']] },
      agents: { collection: 'agents', fields: [['id', 'Agent ID'], ['name', 'Name'], ['enabled', 'Enabled'], ['level', 'Automation level'], ['purpose', 'Purpose']] },
      agentExecutions: { collection: 'agentExecutions', fields: [['id', 'Execution ID'], ['agentId', 'Agent'], ['status', 'Status'], ['when', 'When'], ['reason', 'Reason']] },
      approvals: { collection: 'approvals', fields: [['id', 'Approval ID'], ['type', 'Type'], ['requester', 'Requester'], ['action', 'Action'], ['resource', 'Resource'], ['status', 'Status']] },
      integrations: { collection: 'integrations', fields: [['id', 'Integration ID'], ['name', 'Name'], ['status', 'Status'], ['provider', 'Provider']] },
      notifications: { collection: 'notifications', fields: [['id', 'Notification ID'], ['title', 'Title'], ['type', 'Type'], ['recipientId', 'Recipient'], ['read', 'Read'], ['createdAt', 'Created']] },
      auditLogs: { collection: 'auditLogs', fields: [['id', 'Audit ID'], ['occurredAt', 'When'], ['actor', 'Actor'], ['actorType', 'Actor type'], ['action', 'Action'], ['resource', 'Resource'], ['result', 'Result']] }
    };
    const spec = specs[dataset];
    if (!spec) throw errors.notFound('CSV dataset not found');
    const needed = DATASET_PERMISSIONS[spec.collection];
    if (needed && !(await hasPermission(ctx, needed, this.store))) throw errors.forbidden(`Your role cannot export ${dataset}`);
    const records = await this.store.list<Record<string, unknown>>(spec.collection, undefined, ctx);
    const fields = spec.fields.length
      ? spec.fields
      : Array.from(new Set(records.flatMap((record) => Object.keys(record)))).sort().map((key) => [key, key] as Field);
    const escape = (value: unknown): string => {
      const text = value === undefined || value === null
        ? ''
        : typeof value === 'object' ? JSON.stringify(value) : String(value);
      return `"${text.replace(/"/g, '""')}"`;
    };
    const lines = [fields.map(([, label]) => escape(label)).join(',')];
    for (const record of records) lines.push(fields.map(([key]) => escape(record[key])).join(','));
    await recordAudit(this.store, ctx, {
      actorId: ctx.employeeId,
      actorType: 'Employee',
      action: `Exported ${dataset} CSV`,
      resource: dataset,
      result: 'Success',
      meta: { rows: records.length }
    });
    return {
      filename: `nexora-${dataset}.csv`,
      contentType: 'text/csv; charset=utf-8',
      body: lines.join('\n')
    };
  }
}

/** Read permission needed to export each collection, on top of analytics:export. */
const DATASET_PERMISSIONS: Partial<Record<CollectionName, Permission>> = {
  orders: 'orders:read', customers: 'customers:read', leads: 'sales:read', products: 'inventory:read',
  stockMovements: 'inventory:read', invoices: 'finance:read', payments: 'finance:read', expenses: 'finance:read',
  conversations: 'inbox:read', messages: 'inbox:read', tasks: 'tasks:read', employees: 'employees:read',
  workflows: 'workflows:read', workflowExecutions: 'workflows:read', agents: 'agents:read', agentExecutions: 'agents:read',
  approvals: 'agents:approve', integrations: 'integrations:read', auditLogs: 'audit:read'
};
