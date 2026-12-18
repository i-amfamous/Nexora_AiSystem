import { createHash, randomUUID } from 'node:crypto';
import type { Context } from '../core/types.js';
import type { Store } from '../core/store.js';
import { errors, ApiError } from '../core/errors.js';
import { hasPermission, PERMISSIONS, type Permission } from '../core/rbac.js';
import { login, logout, changePassword, registerBusiness, requestPasswordReset, resetPassword, listSessions, revokeSession, revokeOtherSessions, inviteEmployee, resendInvite, deactivateEmployee, changeEmployeeRole } from '../core/auth.js';
import { recordAudit } from '../core/audit.js';
import { verifyWebhook, getAdapter } from '../core/webhooks.js';
import type { EventHub } from '../core/events.js';
import type { JobQueue } from '../core/queue.js';
import type { StorageService } from '../core/storage.js';
import { AIOrchestrator } from '../core/ai/orchestrator.js';
import { TOOL_NAMES } from '../core/ai/tools.js';
import { runtimeConfig } from '../core/config.js';
import { RESOURCES, createRecord, getRecord, listRecords, parseQuery, removeRecord, updateRecord } from '../modules/records.js';
import { CommunicationModule } from '../modules/communication.js';
import { SalesModule, InventoryModule, FinanceModule, PurchasingModule } from '../modules/commerce.js';
import { WorkflowModule, evaluateConditions } from '../modules/workflow.js';
import { ApprovalsModule } from '../modules/approvals.js';
import { AssistantModule } from '../modules/assistant.js';
import { systemContext } from '../core/notify.js';
import { AGENT_TOOL_MAP } from '../core/ai/tools.js';
import { IntegrationModule } from '../modules/integrations.js';
import { DataProtectionModule } from '../modules/data-protection.js';
import { AnalyticsModule } from '../modules/analytics.js';
import { CustomerNotesModule } from '../modules/customer-notes.js';
import { MonitoringModule } from '../modules/monitoring.js';

export interface ApiRequest {
  method: string;
  path: string;
  url: URL;
  headers: Record<string, string | string[] | undefined>;
  rawBody: string;
  body: Record<string, unknown>;
  ctx?: Context;
  requestId: string;
  ip: string;
}

export interface ApiResponse {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
  raw?: string;
  contentType?: string;
}

interface RouteOptions {
  auth?: boolean;
  permission?: Permission;
  idempotent?: boolean;
}

interface Route {
  method: string;
  regex: RegExp;
  params: string[];
  handler: (req: ApiRequest, params: Record<string, string>) => Promise<ApiResponse>;
  options: RouteOptions;
}

const ok = (body: unknown, status = 200): ApiResponse => ({ status, body });

const DEFAULT_NOTIFICATION_PREFERENCES: Record<string, boolean> = {
  inApp: true,
  desktop: true,
  email: false,
  assignment: true,
  stock: true,
  approval: true,
  workflowFailure: true
};

function publicUser(user: Record<string, unknown>): Record<string, unknown> {
  const { passwordHash: _hash, ...rest } = user;
  return rest;
}

function header(req: ApiRequest, name: string): string {
  const value = req.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] || '' : value || '';
}

export class Router {
  private routes: Route[] = [];
  readonly modules: {
    ai: AIOrchestrator;
    communication: CommunicationModule;
    sales: SalesModule;
    inventory: InventoryModule;
    finance: FinanceModule;
    purchasing: PurchasingModule;
    approvals: ApprovalsModule;
    assistant: AssistantModule;
    workflow: WorkflowModule;
    integrations: IntegrationModule;
    dataProtection: DataProtectionModule;
    analytics: AnalyticsModule;
    customerNotes: CustomerNotesModule;
    monitoring: MonitoringModule;
  };

  constructor(
    private store: Store,
    private events: EventHub,
    private queue: JobQueue,
    storage: StorageService
  ) {
    const ai = new AIOrchestrator(store);
    const inventory = new InventoryModule(store);
    const sales = new SalesModule(store, inventory);
    const finance = new FinanceModule(store, sales);
    const purchasing = new PurchasingModule(store, inventory, sales);
    const communication = new CommunicationModule(store, queue, storage);
    const approvals = new ApprovalsModule(store);
    const workflow = new WorkflowModule(store, queue, ai);
    workflow.useCommunication(communication);
    ai.useServices({
      createDraftOrder: (ctx, input, agentId) => sales.createOrder(ctx, input, { draft: true, agentId }),
      confirmOrder: (ctx, orderId) => sales.updateStatus(ctx, orderId, 'Confirmed'),
      cancelOrder: (ctx, orderId, reason) => sales.updateStatus(ctx, orderId, 'Cancelled', reason),
      createPurchaseRequest: (ctx, input, agentId, agentName) => purchasing.create(ctx, input, { agentId, agentName }),
      decidePurchaseRequest: (ctx, id, approved, note) => purchasing.decide(ctx, id, approved, note),
      recordRefund: (ctx, input, approvalId) => finance.recordRefund(ctx, input, approvalId)
    });
    // Every approval type is carried out by the module that owns the action.
    approvals.register('AI action', (ctx, approval, decision, note) => ai.applyApproval(ctx, approval, decision, note));
    approvals.register('Workflow action', (ctx, approval, decision) => workflow.applyApproval(ctx, approval, decision));
    approvals.register('Workflow review', async (_ctx, _approval, decision) => decision === 'approve' ? 'Reviewed and approved' : 'Reviewed and rejected');
    approvals.register('Expense', (ctx, approval, decision) => finance.decideExpense(ctx, String(approval.resource), decision === 'approve'));
    this.modules = {
      ai,
      communication,
      sales,
      inventory,
      finance,
      purchasing,
      approvals,
      assistant: new AssistantModule(store, ai, communication),
      workflow,
      integrations: new IntegrationModule(store, queue),
      dataProtection: new DataProtectionModule(store),
      analytics: new AnalyticsModule(store, ai),
      customerNotes: new CustomerNotesModule(store),
      monitoring: new MonitoringModule(store)
    };
    this.registerRoutes();
    this.registerQueueHandlers();
  }

  /** Detach event listeners so a closed app stops reacting to business events. */
  close(): void {
    this.modules.workflow.dispose();
    this.modules.assistant.dispose();
  }

  private add(method: string, pattern: string, handler: Route['handler'], options: RouteOptions = {}): void {
    const params: string[] = [];
    const source = pattern.split('/').map((segment) => {
      if (segment.startsWith(':')) {
        params.push(segment.slice(1));
        return '([^/]+)';
      }
      return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }).join('/');
    this.routes.push({ method, regex: new RegExp(`^${source}$`), params, handler, options: { auth: true, ...options } });
  }

  async handle(req: ApiRequest): Promise<ApiResponse> {
    const route = this.routes.find((candidate) => candidate.method === req.method && candidate.regex.test(req.path));
    if (!route) throw errors.notFound('Endpoint not found');
    const match = route.regex.exec(req.path)!;
    const params: Record<string, string> = {};
    route.params.forEach((name, index) => { params[name] = decodeURIComponent(match[index + 1]); });

    if (route.options.auth !== false && !req.ctx) throw errors.unauthorized();
    if (route.options.permission && req.ctx) {
      const allowed = await hasPermission(req.ctx, route.options.permission, this.store);
      if (!allowed) throw errors.forbidden(`Your role does not have ${route.options.permission}`);
    }

    const idempotencyKey = route.options.idempotent ? header(req, 'idempotency-key') : '';
    if (idempotencyKey && req.ctx) {
      const key = createHash('sha256').update(`${req.ctx.businessId}:${req.ctx.userId}:${req.method}:${req.path}:${idempotencyKey}`).digest('hex');
      const cached = await this.store.find<Record<string, unknown>>('idempotency', (record) => record.id === key, req.ctx);
      if (cached) return cached.response as ApiResponse;
    }

    const response = await route.handler(req, params);
    if (idempotencyKey && req.ctx) {
      const key = createHash('sha256').update(`${req.ctx.businessId}:${req.ctx.userId}:${req.method}:${req.path}:${idempotencyKey}`).digest('hex');
      await this.store.insert('idempotency', { id: key, response, createdBy: req.ctx.employeeId }, req.ctx);
    }
    return response;
  }

  private async broadcast(ctx: Context, type: string, payload: Record<string, unknown>, audience?: Permission): Promise<void> {
    await this.events.broadcast(ctx, type, payload, audience);
  }

  private registerQueueHandlers(): void {
    this.queue.register('deliver_message', async (payload, ctx) => {
      const conversationId = String(payload.conversationId || '');
      const messageId = String(payload.messageId || '');
      if (!ctx) throw new Error('Delivery job requires tenant context');
      const channel = String(payload.channel || 'webchat');
      if (!(await this.modules.communication.channelReady(ctx, channel))) {
        await this.store.update('messages', messageId, { status: 'Waiting for channel', deliveryStatus: 'channel_disconnected' }, ctx);
        return;
      }
      const to = String(payload.to || '');
      if (!to) throw new Error('The customer has no address for this channel');
      const adapter = getAdapter(channel);
      const result = await adapter.send({ to, text: String(payload.text || '') });
      await this.store.update('messages', messageId, { status: result.status === 'queued' ? 'Queued' : 'Sent', deliveryStatus: result.status, externalId: result.providerMessageId }, ctx);
      await this.store.update('conversations', conversationId, { last: 'Just now' }, ctx);
    });
  }

  private registerRoutes(): void {
    const p = '/api/v1';
    const notificationPreferences = async (ctx: Context): Promise<Record<string, boolean>> => {
      const business = await this.store.get<Record<string, unknown>>('businesses', ctx.businessId, ctx);
      const stored = (business?.notificationPreferences && typeof business.notificationPreferences === 'object'
        ? business.notificationPreferences : {}) as Record<string, unknown>;
      const result: Record<string, boolean> = { ...DEFAULT_NOTIFICATION_PREFERENCES };
      for (const key of Object.keys(DEFAULT_NOTIFICATION_PREFERENCES)) {
        if (stored[key] !== undefined) result[key] = Boolean(stored[key]);
      }
      return result;
    };

    this.add('GET', `${p}/config`, async () => {
      const config = runtimeConfig();
      return ok({
        production: config.production,
        demoMode: config.demoMode,
        registrationEnabled: true,
        requireHttps: config.requireHttps,
        version: '2.0.0'
      });
    }, { auth: false });
    this.add('GET', `${p}/health`, async () => ok({ status: 'ok', version: '2.0.0', time: new Date().toISOString() }), { auth: false });
    this.add('GET', `${p}/monitoring`, async (req) => ok(await this.modules.monitoring.snapshot(req.ctx!)), { permission: 'analytics:read' });
    this.add('GET', `${p}/meta/permissions`, async (req) => {
      const granted: Record<string, boolean> = {};
      for (const permission of PERMISSIONS) granted[permission] = await hasPermission(req.ctx!, permission, this.store);
      return ok({ permissions: PERMISSIONS, granted, role: req.ctx!.role });
    });

    /* Authentication and sessions */
    this.add('POST', `${p}/auth/register`, async (req) => {
      const result = await registerBusiness(this.store, req.body, req.ip, header(req, 'user-agent'));
      return ok({ token: result.token, user: publicUser(result.user), businessId: result.context.businessId }, 201);
    }, { auth: false, idempotent: true });
    this.add('POST', `${p}/auth/login`, async (req) => {
      const result = await login(this.store, String(req.body.email || ''), String(req.body.password || ''), req.ip, header(req, 'user-agent'));
      return ok({ token: result.token, user: publicUser(result.user), businessId: result.context.businessId });
    }, { auth: false });
    this.add('POST', `${p}/auth/logout`, async (req) => {
      await logout(this.store, req.ctx!);
      return ok({ message: 'Signed out' });
    });
    this.add('POST', `${p}/auth/password/change`, async (req) => {
      await changePassword(this.store, req.ctx!, String(req.body.currentPassword || ''), String(req.body.newPassword || ''));
      return ok({ message: 'Password updated' });
    });
    this.add('GET', `${p}/auth/me`, async (req) => {
      const granted: string[] = [];
      for (const permission of PERMISSIONS) if (await hasPermission(req.ctx!, permission, this.store)) granted.push(permission);
      return ok({ user: publicUser(await this.store.get('users', req.ctx!.userId, req.ctx!) || {}), context: req.ctx!, permissions: granted });
    });
    this.add('POST', `${p}/auth/password-reset/request`, async (req) => {
      const token = await requestPasswordReset(this.store, String(req.body.email || ''));
      const response: Record<string, unknown> = { message: 'If the email has an account, a reset link has been issued.' };
      if (process.env.NODE_ENV !== 'production' && token) response.token = token;
      return ok(response);
    }, { auth: false });
    this.add('POST', `${p}/auth/password-reset/confirm`, async (req) => {
      await resetPassword(this.store, String(req.body.token || ''), String(req.body.password || ''));
      return ok({ message: 'Password updated. Please sign in again.' });
    }, { auth: false });
    this.add('GET', `${p}/auth/sessions`, async (req) => ok({ data: await listSessions(this.store, req.ctx!) }), { permission: 'auth:read' });
    this.add('DELETE', `${p}/auth/sessions/:id`, async (req, params) => {
      await revokeSession(this.store, req.ctx!, params.id);
      return ok({ message: 'Device signed out' });
    }, { permission: 'auth:read' });
    this.add('POST', `${p}/auth/sessions/revoke-others`, async (req) => {
      await revokeOtherSessions(this.store, req.ctx!);
      return ok({ message: 'Other devices signed out' });
    }, { permission: 'auth:read' });

    /* Workspace and people */
    this.add('GET', `${p}/bootstrap`, async (req) => ok(await this.bootstrap(req.ctx!)), { permission: 'business:read' });
    this.add('GET', `${p}/businesses`, async (req) => ok({ data: await this.store.list('businesses', undefined, req.ctx!) }), { permission: 'business:read' });
    this.add('GET', `${p}/businesses/current`, async (req) => ok(await this.store.get('businesses', req.ctx!.businessId, req.ctx!)), { permission: 'business:read' });
    this.add('PATCH', `${p}/businesses/current`, async (req) => {
      const patch = this.pick(req.body, ['name', 'short', 'email', 'phone', 'address', 'region', 'country', 'currency', 'timezone', 'industry', 'tin', 'registrationNumber', 'expenseApprovalThreshold']);
      if (patch.name !== undefined && !String(patch.name).trim()) throw errors.badRequest('Business name is required');
      if (patch.email !== undefined && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(patch.email))) throw errors.badRequest('Enter a valid email address');
      if (patch.expenseApprovalThreshold !== undefined) {
        const threshold = Number(patch.expenseApprovalThreshold);
        if (!Number.isFinite(threshold) || threshold < 0) throw errors.badRequest('The expense approval threshold must be zero or more');
        patch.expenseApprovalThreshold = threshold;
      }
      const business = await this.store.update('businesses', req.ctx!.businessId, patch, req.ctx!);
      await recordAudit(this.store, req.ctx!, { actorId: req.ctx!.employeeId, actorType: 'Employee', action: 'Updated business profile', resource: req.ctx!.businessId, result: 'Success', meta: { fields: Object.keys(patch) } });
      await this.broadcast(req.ctx!, 'business.updated', { business });
      return ok(business);
    }, { permission: 'business:update' });
    this.add('POST', `${p}/employees/invite`, async (req) => {
      const employee = await inviteEmployee(this.store, req.ctx!, req.body);
      await this.broadcast(req.ctx!, 'employee.invited', { employee }, 'employees:read');
      return ok(employee, 201);
    }, { permission: 'employees:invite', idempotent: true });
    this.add('POST', `${p}/employees/:id/invite/resend`, async (req, params) => {
      const result = await resendInvite(this.store, req.ctx!, params.id, req.body);
      await this.broadcast(req.ctx!, 'employee.invited', { id: params.id }, 'employees:read');
      return ok(result);
    }, { permission: 'employees:invite' });
    this.add('POST', `${p}/employees/:id/deactivate`, async (req, params) => {
      await deactivateEmployee(this.store, req.ctx!, params.id, req.body.active !== false);
      return ok({ message: 'Employee access updated' });
    }, { permission: 'employees:deactivate' });
    this.add('POST', `${p}/employees/:id/role`, async (req, params) => {
      await changeEmployeeRole(this.store, req.ctx!, params.id, String(req.body.role || ''), String(req.body.department || ''));
      return ok({ message: 'Role updated' });
    }, { permission: 'employees:update' });
    this.add('GET', `${p}/roles/:id/permissions`, async (_req, params) => ok({ data: await this.store.list('rolePermissions', (record) => record.role === params.id, _req.ctx) }), { permission: 'roles:read' });
    this.add('PUT', `${p}/roles/:id/permissions`, async (req, params) => {
      const permissions = (req.body.permissions || {}) as Record<string, boolean>;
      if (params.id === 'owner') throw errors.forbidden('The business owner always keeps every permission');
      if (!(await this.store.get('roles', params.id, req.ctx!))) throw errors.notFound('Role not found');
      for (const [permission, enabled] of Object.entries(permissions)) {
        if (!PERMISSIONS.includes(permission as Permission)) continue;
        const existing = await this.store.find<Record<string, unknown>>('rolePermissions', (record) => record.role === params.id && record.permission === permission, req.ctx);
        if (existing) await this.store.update('rolePermissions', String(existing.id), { enabled: Boolean(enabled) }, req.ctx);
        else await this.store.insert('rolePermissions', { id: `rp_${params.id}_${permission}`, role: params.id, permission, enabled: Boolean(enabled) }, req.ctx);
      }
      await recordAudit(this.store, req.ctx!, { actorId: req.ctx!.employeeId, actorType: 'Employee', action: 'Changed role permissions', resource: params.id, result: 'Success', meta: permissions });
      return ok({ message: 'Permissions updated' });
    }, { permission: 'roles:update' });

    /* Communication */
    this.add('POST', `${p}/conversations/:id/reply`, async (req, params) => {
      const message = await this.modules.communication.reply(req.ctx!, params.id, String(req.body.text || ''), undefined, { template: req.body.template ? String(req.body.template) : undefined });
      await this.broadcast(req.ctx!, 'message.created', { conversationId: params.id, message }, 'inbox:read');
      return ok(message, 201);
    }, { permission: 'inbox:respond', idempotent: true });
    this.add('POST', `${p}/conversations/:id/notes`, async (req, params) => {
      const text = String(req.body.text ?? '').trim();
      if (!text) throw errors.badRequest('Note text is required');
      const note = await this.modules.communication.addNote(req.ctx!, params.id, text);
      await this.broadcast(req.ctx!, 'conversation.updated', { conversationId: params.id, note }, 'inbox:read');
      return ok(note, 201);
    }, { permission: 'inbox:respond' });
    this.add('POST', `${p}/conversations/:id/drafts`, async (req, params) => {
      if (!Object.prototype.hasOwnProperty.call(req.body, 'text')) throw errors.badRequest('Draft text is required');
      const text = req.body.text === null ? null : String(req.body.text);
      const conversation = await this.modules.communication.updateDraft(req.ctx!, params.id, text);
      await this.broadcast(req.ctx!, 'conversation.updated', { conversation }, 'inbox:read');
      return ok(conversation);
    }, { permission: 'inbox:respond' });
    this.add('POST', `${p}/conversations/:id/assign`, async (req, params) => {
      const conversation = await this.modules.communication.assign(req.ctx!, params.id, req.body.employeeId ? String(req.body.employeeId) : null, req.body.teamId ? String(req.body.teamId) : null);
      await this.broadcast(req.ctx!, 'conversation.updated', { conversation }, 'inbox:read');
      return ok(conversation);
    }, { permission: 'inbox:assign' });
    this.add('POST', `${p}/conversations/:id/takeover`, async (req, params) => {
      const conversation = await this.modules.communication.assign(req.ctx!, params.id, req.ctx!.employeeId, null);
      await this.broadcast(req.ctx!, 'conversation.takeover', { conversation }, 'inbox:read');
      return ok(conversation);
    }, { permission: 'inbox:takeover' });
    this.add('PATCH', `${p}/conversations/:id`, async (req, params) => {
      const conversation = await this.modules.communication.updateMetadata(req.ctx!, params.id, req.body);
      await this.broadcast(req.ctx!, 'conversation.updated', { conversation }, 'inbox:read');
      return ok(conversation);
    }, { permission: 'inbox:categorise' });
    this.add('POST', `${p}/channels/:channel/message`, async (req, params) => {
      const adapter = getAdapter(params.channel);
      const result = await adapter.send({ to: String(req.body.to || ''), text: String(req.body.text || ''), metadata: req.body.metadata as Record<string, unknown> | undefined });
      return ok(result, 202);
    }, { permission: 'inbox:respond' });
    this.add('POST', `${p}/webhooks/:provider`, async (req, params) => {
      const provider = params.provider;
      const verification = await verifyWebhook(this.store, provider, req.rawBody, req.headers);
      const body = JSON.parse(req.rawBody || '{}') as Record<string, unknown>;
      const businessId = String(body.businessId || body.workspaceId || '');
      let ctx: Context | undefined;
      if (businessId) {
        const business = await this.store.get('businesses', businessId);
        if (!business) throw errors.notFound('Workspace not found');
        ctx = await systemContext(this.store, businessId, `webhook ${provider}`);
      }
      if (provider === 'paystack' || provider === 'hubtel' || String(body.event || '').includes('payment')) {
        if (!ctx) throw errors.badRequest('Webhook must include businessId for payment events');
        const reference = String(body.reference || body.eventId || verification.eventId);
        const existing = await this.store.find<Record<string, unknown>>('payments', (payment) => payment.reference === reference, ctx);
        if (existing) return ok({ received: true, duplicate: true });
        const payment = await this.modules.finance.recordPayment(ctx, {
          invoice: String(body.invoice || body.invoiceId || ''),
          amount: Number(body.amount || 0) / 100,
          method: provider,
          reference
        }, true, provider);
        return ok({ received: true, payment });
      }
      if (!ctx) throw errors.badRequest('Webhook must include businessId');
      // Delivery receipts update the message they refer to (FR-04.11).
      if (body.event === 'status' || body.type === 'status' || body.statusUpdate === true) {
        const externalId = String(body.messageId || body.externalId || body.id || '');
        const status = String(body.status || '').toLowerCase();
        if (!externalId || !status) throw errors.badRequest('Status events need messageId and status');
        const updated = await this.modules.communication.deliveryStatus(ctx, provider, externalId, status);
        await this.broadcast(ctx, 'conversation.updated', { externalId, status }, 'inbox:read');
        return ok({ received: true, updated: updated.length });
      }
      const inbound = getAdapter(provider).normalize(body);
      const message = await this.modules.communication.ingest(ctx, inbound, verification.eventId);
      await this.broadcast(ctx, 'message.received', { message }, 'inbox:read');
      return ok({ received: true, message }, 201);
    }, { auth: false });

    /* Customers, sales, orders, inventory, finance */
    this.add('GET', `${p}/customers/duplicates`, async (req) => {
      const customers = await this.store.list<Record<string, unknown>>('customers', undefined, req.ctx!);
      const groups: Record<string, Record<string, unknown>[]> = {};
      for (const customer of customers) {
        const key = String(customer.phone || '').replace(/\s/g, '').toLowerCase();
        if (key) (groups[key] ||= []).push(customer);
      }
      return ok({ data: Object.values(groups).filter((group) => group.length > 1) });
    }, { permission: 'customers:read' });
    this.add('GET', `${p}/customers/:id/notes`, async (req, params) => ok(await this.modules.customerNotes.list(req.ctx!, params.id)), { permission: 'customers:read' });
    this.add('POST', `${p}/customers/:id/notes`, async (req, params) => {
      const note = await this.modules.customerNotes.add(req.ctx!, params.id, String(req.body.text || ''));
      await this.broadcast(req.ctx!, 'customer.updated', { customerId: params.id, note }, 'customers:read');
      return ok(note, 201);
    }, { permission: 'customers:update', idempotent: true });
    this.add('POST', `${p}/customers/:id/merge`, async (req, params) => {
      const sourceId = String(req.body.sourceId || '');
      const { customer, reassigned } = await this.modules.sales.mergeCustomers(req.ctx!, params.id, sourceId);
      await this.modules.dataProtection.deleteData(req.ctx!, { collection: 'customers', id: sourceId, confirmation: 'DELETE' });
      await recordAudit(this.store, req.ctx!, {
        actorId: req.ctx!.employeeId,
        actorType: 'Employee',
        action: 'Merged customer records',
        resource: `${sourceId} -> ${params.id}`,
        result: 'Success',
        meta: { sourceId, targetId: params.id, reassigned }
      });
      await this.broadcast(req.ctx!, 'customer.updated', { customer }, 'customers:read');
      return ok({ customer, mergedSourceId: sourceId, reassigned });
    }, { permission: 'customers:merge', idempotent: true });
    this.add('POST', `${p}/orders`, async (req) => {
      const order = await this.modules.sales.createOrder(req.ctx!, req.body);
      await this.broadcast(req.ctx!, 'order.created', { order }, 'orders:read');
      return ok(order, 201);
    }, { permission: 'orders:create', idempotent: true });
    this.add('POST', `${p}/orders/:id/status`, async (req, params) => {
      const status = String(req.body.status || '');
      if (status === 'Cancelled') throw errors.badRequest('Use the cancel action to cancel an order');
      const order = await this.modules.sales.updateStatus(req.ctx!, params.id, status, String(req.body.reason || ''));
      await this.broadcast(req.ctx!, 'order.updated', { order }, 'orders:read');
      return ok(order);
    }, { permission: 'orders:update' });
    this.add('POST', `${p}/orders/:id/cancel`, async (req, params) => {
      const order = await this.modules.sales.updateStatus(req.ctx!, params.id, 'Cancelled', String(req.body.reason || ''));
      await this.broadcast(req.ctx!, 'order.updated', { order }, 'orders:read');
      return ok(order);
    }, { permission: 'orders:cancel' });
    this.add('POST', `${p}/products`, async (req) => {
      const product = await this.modules.inventory.createProduct(req.ctx!, req.body);
      await this.broadcast(req.ctx!, 'product.created', { product }, 'inventory:read');
      return ok(product, 201);
    }, { permission: 'inventory:create', idempotent: true });
    this.add('POST', `${p}/products/:id/adjust`, async (req, params) => {
      const delta = Number(req.body.delta || 0);
      const product = await this.modules.inventory.adjust(req.ctx!, params.id, delta, String(req.body.reason || req.body.reference || ''), req.body.type ? String(req.body.type) : undefined);
      const released = delta > 0 ? await this.modules.sales.releaseHeldOrders(req.ctx!, params.id) : [];
      await this.broadcast(req.ctx!, 'inventory.updated', { product, released }, 'inventory:read');
      return ok({ ...product, releasedOrders: released });
    }, { permission: 'inventory:adjust', idempotent: true });
    this.add('POST', `${p}/purchase-requests`, async (req) => {
      const request = await this.modules.purchasing.create(req.ctx!, req.body);
      await this.broadcast(req.ctx!, 'purchase-requests.created', { request }, 'purchaseRequests:read');
      return ok(request, 201);
    }, { permission: 'purchaseRequests:create', idempotent: true });
    this.add('POST', `${p}/purchase-requests/:id/approve`, async (req, params) => {
      const request = await this.modules.purchasing.decide(req.ctx!, params.id, req.body.approved !== false, String(req.body.note || req.body.reason || ''));
      await this.broadcast(req.ctx!, 'purchase-requests.updated', { request }, 'purchaseRequests:read');
      return ok(request);
    }, { permission: 'purchaseRequests:approve' });
    this.add('POST', `${p}/purchase-requests/:id/receive`, async (req, params) => {
      const request = await this.modules.purchasing.receive(req.ctx!, params.id, req.body);
      await this.broadcast(req.ctx!, 'inventory.updated', { request }, 'inventory:read');
      return ok(request);
    }, { permission: 'inventory:adjust', idempotent: true });
    this.add('POST', `${p}/stock-movements`, async (req) => {
      const productId = String(req.body.productId || req.body.product || '');
      const delta = Number(req.body.change ?? req.body.delta ?? req.body.qty ?? 0);
      const { product, movement } = await this.modules.inventory.adjustWithMovement(req.ctx!, productId, delta, String(req.body.reason || req.body.reference || req.body.ref || ''), req.body.type ? String(req.body.type) : undefined);
      const released = delta > 0 ? await this.modules.sales.releaseHeldOrders(req.ctx!, productId) : [];
      await this.broadcast(req.ctx!, 'inventory.updated', { product, released }, 'inventory:read');
      return ok({ ...movement, releasedOrders: released }, 201);
    }, { permission: 'inventory:adjust', idempotent: true });
    this.add('POST', `${p}/invoices`, async (req) => {
      const invoice = await this.modules.finance.createInvoice(req.ctx!, req.body);
      await this.broadcast(req.ctx!, 'invoice.created', { invoice }, 'finance:read');
      return ok(invoice, 201);
    }, { permission: 'finance:create', idempotent: true });
    this.add('POST', `${p}/invoices/:id/reminder`, async (req, params) => {
      const message = String(req.body.message || '').trim();
      if (!message) throw errors.badRequest('Reminder message is required');
      const result = await this.modules.finance.sendReminder(req.ctx!, params.id, String(req.body.channel || 'email'), message);
      await this.broadcast(req.ctx!, 'invoice.updated', { invoice: result.invoice }, 'finance:read');
      return ok({ sent: true, providerResult: result.providerResult, invoice: result.invoice }, 202);
    }, { permission: 'finance:update' });
    this.add('POST', `${p}/payments`, async (req) => ok(await this.modules.finance.recordPayment(req.ctx!, req.body), 201), { permission: 'finance:create', idempotent: true });
    this.add('POST', `${p}/payments/:id/verify`, async (req, params) => {
      const provider = String(req.body.provider || '');
      if (!provider) throw errors.badRequest('A trusted payment provider is required');
      const updated = await this.modules.finance.verifyPayment(req.ctx!, params.id, provider, String(req.body.reference || req.body.providerReference || ''));
      await this.broadcast(req.ctx!, 'payments.updated', { payment: updated }, 'finance:read');
      return ok(updated);
    }, { permission: 'finance:verify' });
    this.add('POST', `${p}/expenses`, async (req) => ok(await this.modules.finance.createExpense(req.ctx!, req.body), 201), { permission: 'finance:create', idempotent: true });

    /* Automation and AI */
    this.add('POST', `${p}/workflows/:id/dry-run`, async (req, params) => {
      const workflow = await this.store.get<Record<string, unknown>>('workflows', params.id, req.ctx!);
      if (!workflow) throw errors.notFound('Workflow not found');
      const conditions = Array.isArray(req.body.conditions) ? req.body.conditions as Record<string, unknown>[] : [];
      const actions = Array.isArray(req.body.actions) ? req.body.actions as Record<string, unknown>[] : [];
      const payload = (req.body.payload && typeof req.body.payload === 'object' ? req.body.payload : {}) as Record<string, unknown>;
      const results = evaluateConditions(conditions, payload);
      const matched = results.every((result) => result.passed);
      return ok({ matched, results, actions, wouldEnqueue: matched && workflow.active !== false && workflow.on !== false });
    }, { permission: 'workflows:execute' });
    this.add('POST', `${p}/workflows/:id/toggle`, async (req, params) => {
      const workflow = await this.store.get<Record<string, unknown>>('workflows', params.id, req.ctx!);
      if (!workflow) throw errors.notFound('Workflow not found');
      const updated = await this.store.update('workflows', params.id, { active: req.body.active === undefined ? !workflow.active : Boolean(req.body.active), on: req.body.active === undefined ? !workflow.active : Boolean(req.body.active) }, req.ctx!);
      return ok(updated);
    }, { permission: 'workflows:update' });
    this.add('POST', `${p}/workflows/:id/test`, async (req, params) => {
      const job = await this.queue.enqueue(req.ctx!, {
        type: 'execute_workflow',
        ctx: req.ctx,
        payload: { businessId: req.ctx!.businessId, workflowId: params.id, eventType: 'manual.test', event: req.body.payload || {} },
        idempotencyKey: `workflow-test:${params.id}:${Date.now()}`
      });
      return ok(job, 202);
    }, { permission: 'workflows:execute' });
    this.add('POST', `${p}/workflows/schedule`, async (req) => ok(await this.modules.workflow.schedule(req.ctx!, req.body), 202), { permission: 'workflows:execute' });
    this.add('POST', `${p}/workflows/:id/retry/:executionId`, async (req, params) => {
      const execution = await this.store.get<Record<string, unknown>>('workflowExecutions', params.executionId, req.ctx!);
      if (!execution) throw errors.notFound('Workflow execution not found');
      if (execution.workflowId && execution.workflowId !== params.id) throw errors.badRequest('That execution belongs to a different workflow');
      if (execution.result !== 'Failed') throw errors.conflict('Only failed executions can be retried');
      if (execution.retried) throw errors.conflict('This execution has already been retried');
      const job = await this.queue.enqueue(req.ctx!, {
        type: 'execute_workflow',
        ctx: req.ctx,
        payload: { businessId: req.ctx!.businessId, workflowId: params.id, eventType: String(execution.trigger || 'retry'), event: execution.event || {}, retryOf: params.executionId },
        idempotencyKey: `workflow-retry:${params.executionId}:${Date.now()}`
      });
      await this.store.update('workflowExecutions', params.executionId, { retried: true }, req.ctx!);
      return ok(job, 202);
    }, { permission: 'workflows:execute' });
    this.add('POST', `${p}/agents/:id/run`, async (req, params) => {
      const result = await this.modules.ai.run(req.ctx!, params.id, req.body as { prompt: string });
      await this.broadcast(req.ctx!, 'agent.executed', { result }, 'agents:read');
      return ok(result, 201);
    }, { permission: 'agents:read' });
    this.add('POST', `${p}/agents/:id/configure`, async (req, params) => {
      const config = await this.store.find<Record<string, unknown>>('agentConfigurations', (c) => c.agentId === params.id, req.ctx!);
      if (!config) throw errors.notFound('Agent configuration not found');
      const patch: Record<string, unknown> = {};
      if (req.body.automationLevel !== undefined) {
        const level = String(req.body.automationLevel) === 'approve' ? 'prepare' : String(req.body.automationLevel);
        if (!['suggest', 'prepare', 'execute'].includes(level)) throw errors.badRequest('Invalid automation level');
        patch.automationLevel = level;
      }
      if (req.body.dailyLimit !== undefined) patch.dailyLimit = Math.max(1, Number(req.body.dailyLimit));
      if (req.body.policy !== undefined) patch.policy = String(req.body.policy).slice(0, 4000);
      const updated = await this.store.update('agentConfigurations', String(config.id), patch, req.ctx!);
      await recordAudit(this.store, req.ctx!, { actorId: req.ctx!.employeeId, actorType: 'Employee', action: 'Configured AI agent', resource: params.id, result: 'Success', meta: patch });
      return ok(updated);
    }, { permission: 'agents:configure' });
    this.add('PUT', `${p}/agents/:id/tools/:tool`, async (req, params) => {
      if (!TOOL_NAMES.includes(params.tool) && !AGENT_TOOL_MAP[params.tool]) throw errors.badRequest('Unknown tool');
      const tool = TOOL_NAMES.includes(params.tool) ? params.tool : AGENT_TOOL_MAP[params.tool] || params.tool;
      const permissions = await this.store.list<Record<string, unknown>>('agentPermissions', (record) => record.agentId === params.id && (record.tool === tool || record.legacyTool === params.tool), req.ctx!);
      if (!permissions.length) throw errors.notFound('Tool permission not found');
      let updated: Record<string, unknown> | null = null;
      for (const permission of permissions) updated = await this.store.update('agentPermissions', String(permission.id), { enabled: Boolean(req.body.enabled) }, req.ctx!);
      await recordAudit(this.store, req.ctx!, { actorId: req.ctx!.employeeId, actorType: 'Employee', action: 'Changed agent tool permission', resource: `${params.id}:${params.tool}`, result: 'Success' });
      return ok(updated);
    }, { permission: 'agents:configure' });
    this.add('POST', `${p}/approvals/:id/decide`, async (req, params) => {
      const decision = String(req.body.decision || '') === 'reject' ? 'reject' : 'approve';
      const approval = await this.modules.approvals.decide(req.ctx!, params.id, decision, req.body.note ? String(req.body.note) : '');
      await this.broadcast(req.ctx!, 'approval.decided', { approval }, 'agents:approve');
      return ok(approval);
    }, { permission: 'agents:approve', idempotent: true });

    /* Integrations, notifications, analytics, audit and data protection */
    this.add('POST', `${p}/integrations/:id/connect`, async (req, params) => {
      const integration = await this.modules.integrations.connect(req.ctx!, params.id, req.body);
      if (integration.cat === 'Communication') {
        await this.store.update('communicationChannels', params.id, { status: 'connected' }, req.ctx!);
        // Messages written while the channel was down are sent now.
        await this.modules.communication.flushChannel(req.ctx!, params.id);
      }
      await this.broadcast(req.ctx!, 'integrations.updated', { integration }, 'integrations:read');
      return ok(integration);
    }, { permission: 'integrations:connect' });
    this.add('POST', `${p}/integrations/:id/disconnect`, async (req, params) => {
      const integration = await this.modules.integrations.disconnect(req.ctx!, params.id);
      if (integration.cat === 'Communication') await this.store.update('communicationChannels', params.id, { status: 'off' }, req.ctx!);
      await this.broadcast(req.ctx!, 'integrations.updated', { integration }, 'integrations:read');
      return ok(integration);
    }, { permission: 'integrations:disconnect' });
    this.add('POST', `${p}/integrations/:id/sync`, async (req, params) => ok(await this.modules.integrations.syncNow(req.ctx!, params.id), 202), { permission: 'integrations:connect' });
    this.add('GET', `${p}/integrations/:id/status`, async (req, params) => ok(await this.modules.integrations.status(req.ctx!, params.id)), { permission: 'integrations:read' });
    this.add('GET', `${p}/notifications/preferences`, async (req) => ok(await notificationPreferences(req.ctx!)), { permission: 'notifications:read' });
    this.add('PUT', `${p}/notifications/preferences`, async (req) => {
      const input = (req.body.preferences && typeof req.body.preferences === 'object' ? req.body.preferences : req.body) as Record<string, unknown>;
      const current = await notificationPreferences(req.ctx!);
      const preferences: Record<string, boolean> = { ...current };
      for (const key of Object.keys(DEFAULT_NOTIFICATION_PREFERENCES)) {
        if (input[key] !== undefined) preferences[key] = Boolean(input[key]);
      }
      await this.store.update('businesses', req.ctx!.businessId, { notificationPreferences: preferences }, req.ctx!);
      await recordAudit(this.store, req.ctx!, {
        actorId: req.ctx!.employeeId,
        actorType: 'Employee',
        action: 'Updated notification preferences',
        resource: req.ctx!.businessId,
        result: 'Success',
        meta: preferences
      });
      await this.broadcast(req.ctx!, 'notifications.updated', { preferences }, 'notifications:read');
      return ok(preferences);
    }, { permission: 'notifications:update' });
    this.add('POST', `${p}/notifications/read-all`, async (req) => {
      const notifications = await this.store.list<Record<string, unknown>>('notifications', (n) => n.unread === true, req.ctx!);
      for (const notification of notifications) await this.store.update('notifications', String(notification.id), { unread: false }, req.ctx!);
      await this.broadcast(req.ctx!, 'notifications.updated', { count: notifications.length }, 'notifications:read');
      return ok({ updated: notifications.length });
    }, { permission: 'notifications:update' });
    this.add('GET', `${p}/analytics/:view`, async (req, params) => {
      const range = String(req.url.searchParams.get('range') || '30d');
      const views: Record<string, () => Promise<Record<string, unknown>>> = {
        overview: () => this.modules.analytics.overview(req.ctx!, range),
        sales: () => this.modules.analytics.sales(req.ctx!, range),
        inventory: () => this.modules.analytics.inventory(req.ctx!),
        finance: () => this.modules.analytics.finance(req.ctx!, range),
        communications: () => this.modules.analytics.communications(req.ctx!, range),
        people: () => this.modules.analytics.people(req.ctx!),
        automation: () => this.modules.analytics.automation(req.ctx!)
      };
      const view = views[params.view];
      if (!view) throw errors.notFound('Analytics view not found');
      return ok(await view());
    }, { permission: 'analytics:read' });
    this.add('POST', `${p}/analytics/summary`, async (req) => ok(await this.modules.analytics.summary(req.ctx!, String(req.body.range || '30d'))), { permission: 'analytics:read' });
    this.add('GET', `${p}/analytics/export/:dataset`, async (req, params) => {
      const csv = await this.modules.analytics.exportDataset(req.ctx!, params.dataset);
      return { status: 200, raw: csv.body, contentType: csv.contentType, headers: { 'content-disposition': `attachment; filename="${csv.filename}"` } };
    }, { permission: 'analytics:export' });
    this.add('GET', `${p}/audit-logs/export`, async (req) => {
      const logs = await this.store.list('auditLogs', undefined, req.ctx!);
      return { status: 200, raw: JSON.stringify(logs, null, 2), contentType: 'application/json', headers: { 'content-disposition': 'attachment; filename="nexora-audit-logs.json"' } };
    }, { permission: 'audit:export' });
    this.add('GET', `${p}/data/export`, async (req) => ok(await this.modules.dataProtection.exportData(req.ctx!)), { permission: 'data:export' });
    this.add('POST', `${p}/data/delete`, async (req) => ok(await this.modules.dataProtection.deleteData(req.ctx!, {
      collection: String(req.body.collection || '') as Parameters<Store['get']>[0],
      id: String(req.body.id || ''),
      confirmation: String(req.body.confirmation || '')
    })), { permission: 'data:delete', idempotent: true });
    this.add('GET', `${p}/data/retention`, async (req) => ok(await this.modules.dataProtection.retentionPolicy(req.ctx!)), { permission: 'business:read' });
    this.add('PUT', `${p}/data/retention`, async (req) => ok(await this.modules.dataProtection.updateRetentionPolicy(req.ctx!, req.body)), { permission: 'business:update' });
    this.add('POST', `${p}/files`, async (req) => {
      const stored = await this.modules.communication['storage'].put(req.ctx!, {
        name: String(req.body.name || 'attachment'),
        mimeType: String(req.body.mimeType || 'application/octet-stream'),
        data: Buffer.from(String(req.body.dataBase64 || ''), 'base64'),
        conversationId: req.body.conversationId ? String(req.body.conversationId) : undefined,
        customerId: req.body.customerId ? String(req.body.customerId) : undefined
      });
      return ok(stored, 201);
    }, { permission: 'inbox:read' });
    this.add('GET', `${p}/files/:id`, async (req, params) => {
      const file = await this.modules.communication['storage'].get(req.ctx!, params.id);
      return { status: 200, raw: file.data.toString('base64'), contentType: file.record.mimeType as string, headers: { 'content-encoding': 'base64' } };
    }, { permission: 'inbox:read' });
    this.add('GET', `${p}/jobs`, async (req) => ok({ data: await this.store.list('jobs', undefined, req.ctx!) }), { permission: 'workflows:read' });
    this.add('POST', `${p}/jobs/:id/retry`, async (req, params) => ok(await this.queue.retry(req.ctx!, params.id)), { permission: 'workflows:execute' });

    /* Creation routes that must go through their module rather than generic CRUD */
    this.add('POST', `${p}/employees`, async (req) => {
      const employee = await inviteEmployee(this.store, req.ctx!, req.body);
      await this.broadcast(req.ctx!, 'employee.invited', { employee }, 'employees:read');
      return ok(employee, 201);
    }, { permission: 'employees:invite', idempotent: true });
    this.add('POST', `${p}/messages`, async (req) => {
      const conversationId = String(req.body.conversationId || '');
      if (!conversationId) throw errors.badRequest('Choose the conversation to reply in');
      const message = await this.modules.communication.reply(req.ctx!, conversationId, String(req.body.text || ''), undefined, { template: req.body.template ? String(req.body.template) : undefined });
      await this.broadcast(req.ctx!, 'message.created', { conversationId, message }, 'inbox:read');
      return ok(message, 201);
    }, { permission: 'inbox:respond', idempotent: true });

    /* Generic resource CRUD with tenant scoping, pagination, filtering and sorting */
    for (const [resource, config] of Object.entries(RESOURCES)) {
      this.add('GET', `${p}/${resource}`, async (req) => {
        const result = await listRecords(this.store, req.ctx!, resource, parseQuery(req.url.searchParams));
        return ok(result);
      }, { permission: config.read });
      this.add('GET', `${p}/${resource}/:id`, async (req, params) => ok(await getRecord(this.store, req.ctx!, resource, params.id)), { permission: config.read });
      if (config.create) {
        this.add('POST', `${p}/${resource}`, async (req) => {
          const record = await createRecord(this.store, req.ctx!, resource, req.body);
          await this.broadcast(req.ctx!, `${resource}.created`, { record }, config.read);
          return ok(record, 201);
        }, { permission: config.create, idempotent: true });
      }
      if (config.update) {
        this.add('PATCH', `${p}/${resource}/:id`, async (req, params) => {
          const record = await updateRecord(this.store, req.ctx!, resource, params.id, req.body, header(req, 'if-match') || undefined);
          await this.broadcast(req.ctx!, `${resource}.updated`, { record }, config.read);
          return ok(record);
        }, { permission: config.update });
      }
      if (config.remove) {
        this.add('DELETE', `${p}/${resource}/:id`, async (req, params) => {
          await removeRecord(this.store, req.ctx!, resource, params.id);
          await this.broadcast(req.ctx!, `${resource}.deleted`, { id: params.id }, config.read);
          return ok({ message: 'Deleted' });
        }, { permission: config.remove });
      }
    }
  }

  private pick(input: Record<string, unknown>, keys: string[]): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const key of keys) if (input[key] !== undefined) result[key] = input[key];
    return result;
  }

  private async bootstrap(ctx: Context): Promise<Record<string, unknown>> {
    // Only send what the signed-in role may read. Hiding a page in the UI is not
    // a security boundary, so every collection is filtered here as well.
    const granted = new Set<string>();
    for (const permission of PERMISSIONS) if (await hasPermission(ctx, permission, this.store)) granted.add(permission);
    const can = (permission: Permission) => granted.has(permission);
    const list = async (collection: Parameters<Store['list']>[0], permission?: Permission) =>
      (!permission || can(permission)) ? this.store.list<Record<string, unknown>>(collection, undefined, ctx) : [];

    const [business, departments, roles, employees, channels, customers, products, suppliers, movements, purchaseRequests, orders, leads, invoices, payments, expenses, tasks, conversations, messages, attachments, agents, agentPermissions, approvals, workflows, executions, integrations, notifications, auditLogs, sessions, conversationNotes, customerNotes, workflowTriggers] = await Promise.all([
      this.store.get<Record<string, unknown>>('businesses', ctx.businessId, ctx),
      list('departments'), list('roles'), list('employees'), list('communicationChannels'),
      list('customers', 'customers:read'), list('products', 'inventory:read'), list('suppliers', 'suppliers:read'),
      list('stockMovements', 'inventory:read'), list('purchaseRequests', 'purchaseRequests:read'), list('orders', 'orders:read'),
      list('leads', 'sales:read'), list('invoices', 'finance:read'), list('payments', 'finance:read'), list('expenses', 'finance:read'),
      list('tasks', 'tasks:read'), list('conversations', 'inbox:read'), list('messages', 'inbox:read'), list('messageAttachments', 'inbox:read'),
      list('agents', 'agents:read'), list('agentPermissions', 'agents:read'), list('approvals', 'agents:read'),
      list('workflows', 'workflows:read'), list('workflowExecutions', 'workflows:read'), list('integrations', 'integrations:read'),
      list('notifications'), list('auditLogs', 'audit:read'), list('sessions'), list('conversationNotes', 'inbox:read'),
      list('customerNotes', 'customers:read'), list('workflowTriggers', 'workflows:read')
    ]);
    const employeeName = (id: unknown) => String(employees.find((employee) => employee.id === id)?.name || id || '');
    const agentName = (id: unknown) => String(agents.find((agent) => agent.id === id)?.name || id || '');
    const series = can('analytics:read') ? await this.modules.analytics.series(ctx, 30) : null;
    const quarter = can('analytics:read') ? await this.modules.analytics.series(ctx, 90) : null;

    const messageMap = new Map<string, Record<string, unknown>[]>();
    for (const message of messages.slice().sort((a, b) => String(a.at || a.createdAt).localeCompare(String(b.at || b.createdAt)))) {
      const key = String(message.conversationId || '');
      const listForConversation = messageMap.get(key) || [];
      const attached = attachments.filter((attachment) => attachment.messageId === message.id).map((attachment) => attachment.name);
      const sentBy = String(message.sentBy || '');
      listForConversation.push({
        id: message.id,
        dir: message.dir || message.direction,
        text: message.text,
        at: message.at,
        status: message.status,
        ai: sentBy.startsWith('agent:'),
        by: sentBy.startsWith('agent:') ? agentName(sentBy.slice(6)) : sentBy,
        attach: attached[0]
      });
      messageMap.set(key, listForConversation);
    }

    return {
      business,
      notificationPreferences: (business?.notificationPreferences && typeof business.notificationPreferences === 'object'
        ? business.notificationPreferences : DEFAULT_NOTIFICATION_PREFERENCES),
      conversationNotes,
      customerNotes,
      departments,
      roles,
      // Everyone needs colleague names to render records; contact details and
      // account state are only sent to people who may manage employees.
      employees: can('employees:read') ? employees : employees.map((employee) => ({
        id: employee.id, name: employee.name, role: employee.role, dept: employee.dept, status: employee.status
      })),
      channels: Object.fromEntries(channels.map((channel) => [channel.id, channel])),
      customers,
      products,
      suppliers: suppliers.map((supplier) => ({
        ...supplier,
        open: purchaseRequests.filter((request) => request.supplier === supplier.id && ['Pending approval', 'Approved'].includes(String(request.status))).length
      })),
      movements: movements.map((movement) => ({
        ...movement,
        product: movement.product ?? movement.productId,
        qty: movement.qty ?? movement.change,
        after: movement.after ?? movement.balance,
        ref: movement.ref ?? movement.reference ?? movement.reason,
        when: movement.when || movement.createdAt
      })).sort((a, b) => String(b.when).localeCompare(String(a.when))),
      purchaseRequests: purchaseRequests.map((request) => ({
        ...request,
        by: request.byType === 'ai' ? String(request.by || '') : employeeName(request.requestedBy || request.by),
        reviewer: request.reviewedBy ? employeeName(request.reviewedBy) : ''
      })),
      orders,
      leads,
      invoices,
      payments: payments.map((payment) => ({
        ...payment,
        verified: payment.status === 'Verified',
        provider: payment.verifiedBy || '',
        when: payment.when || payment.at || payment.createdAt,
        ref: payment.ref ?? payment.reference ?? '',
        by: payment.recordedBy ? employeeName(payment.recordedBy) : String(payment.verifiedBy || 'System')
      })),
      expenses,
      tasks,
      conversations: conversations.map((conversation) => ({
        ...conversation,
        prio: conversation.prio ?? conversation.priority,
        cat: conversation.cat ?? conversation.category,
        handler: conversation.mode || conversation.handler,
        agent: conversation.agent || agents.find((agent) => agent.id === 'support' && agent.enabled)?.name || agents.find((agent) => agent.enabled && agent.id === 'sales')?.name || '',
        time: conversation.time || conversation.last,
        messages: messageMap.get(String(conversation.id)) || []
      })),
      agents: agents.map((agent) => ({
        ...agent,
        desc: agent.description || agent.desc,
        on: agent.enabled ?? agent.on,
        level: agent.automationLevel || agent.level,
        success: agent.successRate ?? agent.success,
        escal: agent.escalations ?? agent.escal,
        usage: agent.usagePercent ?? agent.usage,
        locked: agent.lockedActions || agent.locked,
        tools: agentPermissions.filter((permission) => permission.agentId === agent.id).map((permission) => [permission.legacyTool || permission.tool, permission.description, permission.enabled])
      })),
      approvals,
      workflows,
      workflowTriggers,
      executions: executions.map((execution): Record<string, unknown> => ({
        ...execution,
        wf: execution.wf ?? execution.workflowId,
        dur: execution.dur ?? execution.duration
      })).sort((a, b) => String(b.when).localeCompare(String(a.when))),
      integrations,
      notifications: notifications.filter((notification) => !notification.recipientId || notification.recipientId === ctx.employeeId)
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))),
      audit: auditLogs.map((log) => ({
        when: log.occurredAt || log.when,
        actor: log.actorType === 'Employee' ? employeeName(log.actor || log.actorId) : log.actorType === 'AI agent' ? agentName(log.actor || log.actorId) : (log.actor || log.actorId),
        type: log.actorType || log.type,
        action: log.action,
        res: log.resource || log.res,
        result: log.result,
        approval: log.approvalReference || log.approval || ''
      })).sort((a, b) => String(b.when).localeCompare(String(a.when))),
      sessions: sessions.filter((session) => session.employeeId === ctx.employeeId && session.active !== false)
        .map((session) => ({ ...session, current: session.id === ctx.sessionId, tokenHash: undefined })),
      sales30: series?.sales || [],
      sales30prev: series?.previousSales || [],
      salesByChannel: series?.salesByChannel || [],
      convVolume: series?.conversations || [],
      aiHandled: series?.aiHandled || [],
      sales90: quarter?.sales || [],
      sales90prev: quarter?.previousSales || [],
      permissions: [...granted],
      generatedAt: new Date().toISOString()
    };
  }
}
