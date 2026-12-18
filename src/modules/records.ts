import type { Context } from '../core/types.js';
import type { Store } from '../core/store.js';
import type { Permission } from '../core/rbac.js';
import { errors } from '../core/errors.js';
import { recordAudit } from '../core/audit.js';
import { bus } from '../core/events.js';
import { parseDueDate, displayDate } from '../core/dates.js';

const DONE_STATUSES = ['Done', 'Completed'];

function emitEvent(ctx: Context, type: string, payload: Record<string, unknown>): void {
  bus.emit('business-event', { type, businessId: ctx.businessId, payload, occurredAt: new Date().toISOString(), eventId: `${type}:${String(payload.id || '')}:${Date.now()}` });
}

/** Normalise a task's due date and derive the overdue flag from it. */
function applyTaskDates(task: Record<string, unknown>, today = new Date().toISOString().slice(0, 10)): void {
  const raw = task.dueDate !== undefined ? task.dueDate : task.due;
  if (raw === undefined) return;
  const dueDate = parseDueDate(raw, today);
  if (String(raw ?? '').trim() && !dueDate) throw errors.badRequest('Enter the due date as a date, for example 2026-11-28');
  task.dueDate = dueDate || null;
  task.due = dueDate ? displayDate(dueDate) : '';
}

async function notifyAssignee(store: Store, ctx: Context, task: Record<string, unknown>): Promise<void> {
  const who = String(task.who || '');
  if (!who || who === ctx.employeeId) return;
  await store.insert('notifications', {
    title: 'New task assigned to you',
    body: String(task.title || task.name || 'Task'),
    type: 'task',
    unread: true,
    go: '#/tasks',
    recipientId: who,
    channels: ['inApp', 'desktop']
  }, ctx);
}

export interface ResourceConfig {
  collection: Parameters<Store['list']>[0];
  read: Permission;
  create?: Permission;
  update?: Permission;
  remove?: Permission;
  label: string;
}

export const RESOURCES: Record<string, ResourceConfig> = {
  employees: { collection: 'employees', read: 'employees:read', create: 'employees:invite', update: 'employees:update', remove: 'data:delete', label: 'Employee' },
  departments: { collection: 'departments', read: 'departments:read', create: 'departments:create', update: 'departments:update', remove: 'data:delete', label: 'Department' },
  roles: { collection: 'roles', read: 'roles:read', update: 'roles:update', label: 'Role' },
  customers: { collection: 'customers', read: 'customers:read', create: 'customers:create', update: 'customers:update', remove: 'data:delete', label: 'Customer' },
  conversations: { collection: 'conversations', read: 'inbox:read', create: 'inbox:respond', update: 'inbox:assign', remove: 'data:delete', label: 'Conversation' },
  messages: { collection: 'messages', read: 'inbox:read', create: 'inbox:respond', label: 'Message' },
  channels: { collection: 'communicationChannels', read: 'integrations:read', update: 'integrations:connect', label: 'Channel' },
  leads: { collection: 'leads', read: 'sales:read', create: 'sales:create', update: 'sales:update', remove: 'data:delete', label: 'Lead' },
  orders: { collection: 'orders', read: 'orders:read', create: 'orders:create', update: 'orders:update', remove: 'data:delete', label: 'Order' },
  products: { collection: 'products', read: 'inventory:read', create: 'inventory:create', update: 'inventory:create', remove: 'data:delete', label: 'Product' },
  inventory: { collection: 'inventory', read: 'inventory:read', update: 'inventory:adjust', label: 'Inventory' },
  suppliers: { collection: 'suppliers', read: 'suppliers:read', create: 'suppliers:create', update: 'suppliers:create', label: 'Supplier' },
  invoices: { collection: 'invoices', read: 'finance:read', create: 'finance:create', update: 'finance:update', remove: 'data:delete', label: 'Invoice' },
  payments: { collection: 'payments', read: 'finance:read', create: 'finance:create', update: 'finance:verify', label: 'Payment' },
  expenses: { collection: 'expenses', read: 'finance:read', create: 'finance:create', update: 'finance:update', label: 'Expense' },
  tasks: { collection: 'tasks', read: 'tasks:read', create: 'tasks:create', update: 'tasks:update', remove: 'data:delete', label: 'Task' },
  workflows: { collection: 'workflows', read: 'workflows:read', create: 'workflows:create', update: 'workflows:update', remove: 'data:delete', label: 'Workflow' },
  'workflow-triggers': { collection: 'workflowTriggers', read: 'workflows:read', create: 'workflows:create', update: 'workflows:update', remove: 'data:delete', label: 'Workflow trigger' },
  agents: { collection: 'agents', read: 'agents:read', update: 'agents:configure', label: 'Agent' },
  integrations: { collection: 'integrations', read: 'integrations:read', create: 'integrations:connect', update: 'integrations:connect', label: 'Integration' },
  notifications: { collection: 'notifications', read: 'notifications:read', update: 'notifications:update', label: 'Notification' },
  'audit-logs': { collection: 'auditLogs', read: 'audit:read', label: 'Audit log' },
  approvals: { collection: 'approvals', read: 'agents:approve', update: 'agents:approve', label: 'Approval' },
  files: { collection: 'fileRecords', read: 'inbox:read', label: 'File' },
  'stock-movements': { collection: 'stockMovements', read: 'inventory:read', create: 'inventory:adjust', label: 'Stock movement' },
  'purchase-requests': { collection: 'purchaseRequests', read: 'purchaseRequests:read', create: 'purchaseRequests:create', update: 'purchaseRequests:approve', label: 'Purchase request' },
  'sales-activities': { collection: 'salesActivities', read: 'sales:read', create: 'sales:create', label: 'Sales activity' },
  'agent-executions': { collection: 'agentExecutions', read: 'agents:read', label: 'Agent execution' },
  'workflow-executions': { collection: 'workflowExecutions', read: 'workflows:read', label: 'Workflow execution' },
  'channel-connections': { collection: 'channelConnections', read: 'integrations:read', update: 'integrations:connect', label: 'Channel connection' }
};

/** Fields every record carries that only the server may set. */
const SYSTEM_FIELDS = ['businessId', 'createdAt', 'updatedAt', 'version'];

/**
 * Fields owned by business logic rather than by generic editing. On create they
 * are stripped and the server supplies its own values; on update a request that
 * tries to change one is rejected with a pointer to the operation that owns it.
 * Without this, PATCH /orders/:id could rewrite a total or mark a payment as
 * verified and bypass every rule in the domain modules.
 */
const MANAGED_FIELDS: Record<string, { fields: string[]; hint: string }> = {
  employees: { fields: ['role', 'status', 'email', 'statusBeforeDeactivation', 'dept'], hint: 'Use the invite, role or access actions on the Employees page.' },
  customers: { fields: ['value', 'orders', 'duplicateOf'], hint: 'Lifetime value and order counts are calculated from orders.' },
  conversations: { fields: ['mode', 'assignee', 'teamId', 'handler', 'customer', 'channel', 'escalated'], hint: 'Use assign, take over or hand back on the conversation.' },
  orders: { fields: ['status', 'items', 'total', 'pay', 'history', 'by', 'customer', 'stockApplied', 'stockHeld', 'aiDraft', 'approvalId'], hint: 'Use the order status and cancel actions. Totals are calculated by the server.' },
  products: { fields: ['stock', 'sold30'], hint: 'Change stock with a stock adjustment so the movement is recorded.' },
  inventory: { fields: ['quantity'], hint: 'Change stock with a stock adjustment so the movement is recorded.' },
  invoices: { fields: ['total', 'paid', 'status', 'customer', 'order', 'history'], hint: 'Invoice balances change only through recorded payments.' },
  payments: { fields: ['amount', 'invoice', 'customer', 'status', 'verified', 'verifiedBy', 'verifiedAt', 'type'], hint: 'Payments are verified only through a trusted payment provider.' },
  expenses: { fields: ['status', 'by', 'amount', 'approvalId'], hint: 'Expense approval is decided in the approvals queue.' },
  workflows: { fields: ['runs', 'ok', 'last'], hint: 'Run statistics are recorded by the workflow engine.' },
  agents: { fields: ['runs', 'successRate', 'escalations', 'usagePercent', 'automationLevel', 'level'], hint: 'Use the agent configuration actions.' },
  integrations: { fields: ['status', 'credentials', 'credentialsEncrypted', 'failureCount'], hint: 'Use connect or disconnect on the integration.' },
  channels: { fields: ['status'], hint: 'Use connect or disconnect on the integration.' },
  'channel-connections': { fields: ['status'], hint: 'Use connect or disconnect on the integration.' },
  approvals: { fields: ['status', 'reviewedBy', 'decidedAt', 'executionResult', 'proposed', 'requester', 'requesterType', 'type', 'kind'], hint: 'Approve or reject through the approvals queue.' },
  'purchase-requests': { fields: ['status', 'reviewedBy', 'by', 'byType', 'requestedBy', 'receivedAt', 'decidedAt', 'approval'], hint: 'Use approve, reject or receive on the purchase request.' },
  notifications: { fields: ['recipientId', 'type', 'title', 'body', 'go', 'channels'], hint: 'Only the read state of a notification can be changed.' }
};

/** Values the server always owns when a record is created through the generic API. */
const CREATE_STRIP: Record<string, string[]> = {
  customers: ['value', 'orders', 'duplicateOf'],
  conversations: ['escalated', 'assignee', 'mode', 'handler'],
  workflows: ['runs', 'ok', 'last'],
  integrations: ['status', 'credentials', 'credentialsEncrypted', 'failureCount'],
  tasks: ['overdue', 'completedAt', 'createdBy'],
  leads: ['orderId'],
  suppliers: ['open'],
  'workflow-triggers': [],
  departments: [],
  'sales-activities': ['by']
};

function stripForCreate(resource: string, input: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = { ...input };
  for (const field of SYSTEM_FIELDS) delete clean[field];
  for (const field of CREATE_STRIP[resource] || []) delete clean[field];
  return clean;
}

function assertEditable(resource: string, input: Record<string, unknown>, current: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = { ...input };
  for (const field of [...SYSTEM_FIELDS, 'id']) delete clean[field];
  const managed = MANAGED_FIELDS[resource];
  if (!managed) return clean;
  for (const field of managed.fields) {
    if (!(field in clean)) continue;
    // Re-sending the unchanged value (forms often post the whole record) is harmless.
    if (JSON.stringify(clean[field]) === JSON.stringify(current[field])) { delete clean[field]; continue; }
    throw errors.badRequest(`${field} cannot be edited directly. ${managed.hint}`, { field });
  }
  return clean;
}

export interface QueryOptions {
  page: number;
  pageSize: number;
  sort?: string;
  order: 'asc' | 'desc';
  q?: string;
  filters: Record<string, unknown>;
}

const RESERVED = new Set(['page', 'pageSize', 'sort', 'order', 'q', 'limit', 'offset']);

export function parseQuery(searchParams: URLSearchParams): QueryOptions {
  const page = Math.max(1, Number(searchParams.get('page') || 1) || 1);
  const pageSize = Math.min(200, Math.max(1, Number(searchParams.get('pageSize') || searchParams.get('limit') || 50) || 50));
  const filters: Record<string, unknown> = {};
  for (const [key, value] of searchParams.entries()) {
    if (!RESERVED.has(key) && value !== '') filters[key] = value;
  }
  return {
    page,
    pageSize,
    sort: searchParams.get('sort') || undefined,
    order: searchParams.get('order') === 'desc' ? 'desc' : 'asc',
    q: searchParams.get('q') || undefined,
    filters
  };
}

export async function listRecords<T extends Record<string, unknown>>(
  store: Store,
  ctx: Context,
  resource: string,
  query: QueryOptions
): Promise<{ data: T[]; meta: Record<string, unknown> }> {
  const config = RESOURCES[resource];
  if (!config) throw errors.notFound('Resource not found');
  let records = await store.list<Record<string, unknown>>(config.collection, undefined, ctx);
  const q = query.q?.toLowerCase();
  if (q) {
    records = records.filter((record) => Object.values(record).some((value) => typeof value === 'string' && value.toLowerCase().includes(q)));
  }
  for (const [key, value] of Object.entries(query.filters)) {
    records = records.filter((record) => {
      const candidate = record[key];
      if (Array.isArray(candidate)) return candidate.some((item) => String(item) === String(value));
      return String(candidate) === String(value);
    });
  }
  if (query.sort) {
    records.sort((a, b) => {
      const left = a[query.sort!] ?? '';
      const right = b[query.sort!] ?? '';
      if (typeof left === 'number' && typeof right === 'number') return left - right;
      return String(left).localeCompare(String(right));
    });
    if (query.order === 'desc') records.reverse();
  }
  const total = records.length;
  const offset = (query.page - 1) * query.pageSize;
  return {
    data: records.slice(offset, offset + query.pageSize) as T[],
    meta: { total, page: query.page, pageSize: query.pageSize, pageCount: Math.ceil(total / query.pageSize) }
  };
}

export async function getRecord(store: Store, ctx: Context, resource: string, id: string): Promise<Record<string, unknown>> {
  const config = RESOURCES[resource];
  if (!config) throw errors.notFound('Resource not found');
  const record = await store.get<Record<string, unknown>>(config.collection, id, ctx);
  if (!record) throw errors.notFound(`${config.label} not found`);
  return record;
}

export async function createRecord(
  store: Store,
  ctx: Context,
  resource: string,
  input: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const config = RESOURCES[resource];
  if (!config || !config.create) throw errors.badRequest('This resource cannot be created');
  if (input.id && await store.get(config.collection, String(input.id), ctx)) {
    throw errors.conflict(`${config.label} already exists`);
  }
  const clean = stripForCreate(resource, input);
  if (resource === 'customers') Object.assign(clean, { value: 0, orders: 0 });
  if (resource === 'conversations') Object.assign(clean, { mode: 'ai', assignee: null, status: clean.status || 'Open', priority: clean.priority ?? 2 });
  if (resource === 'sales-activities') Object.assign(clean, { by: ctx.employeeId, at: clean.at || new Date().toISOString() });
  if (resource === 'workflows') Object.assign(clean, { runs: 0, ok: 0, last: 'Never' });
  if (resource === 'tasks') {
    if (!String(clean.title || clean.name || '').trim()) throw errors.badRequest('Task title is required');
    if (clean.who) {
      const assignee = await store.get<Record<string, unknown>>('employees', String(clean.who), ctx);
      if (!assignee) throw errors.badRequest('Assign the task to an existing employee');
    }
    clean.createdBy = ctx.employeeId;
    if (!clean.status) clean.status = 'To do';
    applyTaskDates(clean);
    const dueDate = String(clean.dueDate || '');
    clean.overdue = Boolean(dueDate) && dueDate < new Date().toISOString().slice(0, 10) && !DONE_STATUSES.includes(String(clean.status));
  }
  const record = await store.insert(config.collection, { ...clean, version: 1 }, ctx);
  if (resource === 'tasks') {
    await notifyAssignee(store, ctx, record);
    emitEvent(ctx, 'task.created', { id: record.id, taskId: record.id, who: record.who, status: record.status, priority: record.priority ?? record.prio });
  }
  if (resource === 'customers') {
    const tags = Array.isArray(record.tags) ? record.tags as unknown[] : [];
    emitEvent(ctx, 'customer.created', { id: record.id, customerId: record.id, category: tags.map(String).join(', '), tags, city: record.city || '', who: record.owner || ctx.employeeId });
  }
  await recordAudit(store, ctx, {
    actorId: ctx.employeeId,
    actorType: 'Employee',
    action: `Created ${config.label.toLowerCase()}`,
    resource: String(record.id),
    result: 'Success'
  });
  return record;
}

export async function updateRecord(
  store: Store,
  ctx: Context,
  resource: string,
  id: string,
  input: Record<string, unknown>,
  ifMatch?: string
): Promise<Record<string, unknown>> {
  const config = RESOURCES[resource];
  if (!config || !config.update) throw errors.badRequest('This resource cannot be updated');
  const current = await getRecord(store, ctx, resource, id);
  if (ifMatch && String(current.updatedAt) !== ifMatch && String(current.version) !== ifMatch) {
    throw errors.conflict('The record changed since you opened it. Reload and try again.', { current });
  }
  if (resource === 'notifications') {
    // People manage their own notifications only, and only the read state.
    if (current.recipientId && current.recipientId !== ctx.employeeId) throw errors.notFound('Notification not found');
    const unknown = Object.keys(input).filter((key) => !['unread', 'id'].includes(key));
    if (unknown.length) throw errors.badRequest('Only the read state of a notification can be changed', { fields: unknown });
  }
  if (resource === 'tasks' && input.who !== undefined && input.who !== current.who && input.who) {
    const assignee = await store.get<Record<string, unknown>>('employees', String(input.who), ctx);
    if (!assignee) throw errors.badRequest('Assign the task to an existing employee');
  }
  input = assertEditable(resource, input, current);
  if (resource === 'tasks') {
    if (input.due !== undefined || input.dueDate !== undefined) applyTaskDates(input);
    const status = String(input.status ?? current.status ?? '');
    const dueDate = String((input.dueDate !== undefined ? input.dueDate : current.dueDate) || '');
    input.overdue = Boolean(dueDate) && dueDate < new Date().toISOString().slice(0, 10) && !DONE_STATUSES.includes(status);
    if (DONE_STATUSES.includes(status) && !DONE_STATUSES.includes(String(current.status))) input.completedAt = new Date().toISOString();
  }
  const record = await store.update(config.collection, id, {
    ...input,
    id: current.id,
    businessId: current.businessId,
    version: Number(current.version || 0) + 1
  }, ctx);
  await recordAudit(store, ctx, {
    actorId: ctx.employeeId,
    actorType: 'Employee',
    action: `Updated ${config.label.toLowerCase()}`,
    resource: id,
    result: 'Success',
    meta: { fields: Object.keys(input) }
  });
  if (resource === 'tasks' && record) {
    if (input.who !== undefined && input.who !== current.who) await notifyAssignee(store, ctx, record);
    if (input.status !== undefined && input.status !== current.status) {
      emitEvent(ctx, 'task.status_changed', { id: record.id, taskId: record.id, status: record.status, who: record.who });
    }
  }
  return record!;
}

export async function removeRecord(store: Store, ctx: Context, resource: string, id: string): Promise<void> {
  const config = RESOURCES[resource];
  if (!config || !config.remove) throw errors.badRequest('This resource cannot be deleted');
  const current = await getRecord(store, ctx, resource, id);
  // Deleting an order that holds stock or an invoice with payments would leave
  // inventory and balances wrong, so those must be cancelled first.
  if (resource === 'orders' && !['Draft', 'Cancelled', 'On hold'].includes(String(current.status)) && current.stockApplied) {
    throw errors.conflict('Cancel the order before deleting it so its stock is returned');
  }
  if (resource === 'invoices' && Number(current.paid || 0) > 0) {
    throw errors.conflict('This invoice has recorded payments and cannot be deleted');
  }
  await store.remove(config.collection, id, ctx);
  await recordAudit(store, ctx, {
    actorId: ctx.employeeId,
    actorType: 'Employee',
    action: `Deleted ${config.label.toLowerCase()}`,
    resource: id,
    result: 'Success'
  });
}
