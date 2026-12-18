import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { startTestApp, api, login } from './helpers.js';

/* Business-rule tests for the logic layer: every rule here is enforced by the
   server, whatever the UI does. */

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check, timeoutMs = 4000) {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeoutMs) return value;
    await wait(50);
  }
}

async function bootstrap(env, token) {
  const result = await api(env.base, '/bootstrap', { token });
  assert.equal(result.status, 200, result.text);
  return result.body.data;
}

function futureDate(days) {
  return new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
}

async function loginAs(env, data, role) {
  const employee = data.employees.find((item) => item.role === role && item.status === 'active');
  assert.ok(employee, `fixture needs an active ${role}`);
  return login(env.base, employee.email, env.fixtures.ownerPassword);
}

test('generic editing cannot bypass business rules', async (t) => {
  const env = await startTestApp();
  t.after(env.cleanup);
  const { token } = await login(env.base);
  const data = await bootstrap(env, token);

  const order = data.orders[0];
  const total = await api(env.base, `/orders/${order.id}`, { method: 'PATCH', token, body: { total: 1 } });
  assert.equal(total.status, 400);
  assert.match(total.body.error.message, /cannot be edited directly/);

  const status = await api(env.base, `/orders/${order.id}`, { method: 'PATCH', token, body: { status: 'Delivered' } });
  assert.equal(status.status, 400);

  const payment = data.payments[0];
  const verify = await api(env.base, `/payments/${payment.id}`, { method: 'PATCH', token, body: { status: 'Verified', verified: true } });
  assert.equal(verify.status, 400);

  const product = data.products[0];
  const stock = await api(env.base, `/products/${product.id}`, { method: 'PATCH', token, body: { stock: 999 } });
  assert.equal(stock.status, 400);

  const sales = data.employees.find((employee) => employee.role === 'sales');
  const promote = await api(env.base, `/employees/${sales.id}`, { method: 'PATCH', token, body: { role: 'owner' } });
  assert.equal(promote.status, 400);
  const ownerRole = await api(env.base, `/employees/${sales.id}/role`, { method: 'POST', token, body: { role: 'owner' } });
  assert.equal(ownerRole.status, 400);

  const approval = data.approvals.find((item) => item.status === 'Pending');
  const forced = await api(env.base, `/approvals/${approval.id}`, { method: 'PATCH', token, body: { status: 'Approved' } });
  assert.equal(forced.status, 400);

  // Re-sending an unchanged managed value with other edits is accepted.
  const rename = await api(env.base, `/products/${product.id}`, { method: 'PATCH', token, body: { stock: product.stock, name: 'Renamed product' } });
  assert.equal(rename.status, 200, rename.text);
});

test('orders move stock through a validated lifecycle and keep customer totals in step', async (t) => {
  const env = await startTestApp();
  t.after(env.cleanup);
  const { token } = await login(env.base);
  let data = await bootstrap(env, token);
  const product = data.products.find((item) => Number(item.stock) >= 10);
  const customer = data.customers[1];

  const created = await api(env.base, '/orders', { method: 'POST', token, body: { customer: customer.id, items: [[product.id, 2], [product.id, 1]], channel: 'webchat' } });
  assert.equal(created.status, 201, created.text);
  const order = created.body.data;
  assert.equal(order.status, 'Confirmed');
  assert.equal(order.total, Number(product.price) * 3, 'duplicate lines are merged and priced by the server');
  assert.deepEqual(order.nextStatuses, ['Processing', 'Cancelled']);

  data = await bootstrap(env, token);
  assert.equal(data.products.find((item) => item.id === product.id).stock, Number(product.stock) - 3);
  assert.ok(data.movements.some((movement) => movement.reference === order.id && movement.type === 'Sale' && movement.qty === -3));
  const customerAfter = data.customers.find((item) => item.id === customer.id);
  assert.ok(customerAfter.value >= order.total);

  const skip = await api(env.base, `/orders/${order.id}/status`, { method: 'POST', token, body: { status: 'Delivered' } });
  assert.equal(skip.status, 409, 'an order cannot jump from confirmed to delivered');

  const noReason = await api(env.base, `/orders/${order.id}/cancel`, { method: 'POST', token, body: {} });
  assert.equal(noReason.status, 400);
  const cancelled = await api(env.base, `/orders/${order.id}/cancel`, { method: 'POST', token, body: { reason: 'Customer changed their mind' } });
  assert.equal(cancelled.status, 200, cancelled.text);
  assert.equal(cancelled.body.data.status, 'Cancelled');

  data = await bootstrap(env, token);
  assert.equal(data.products.find((item) => item.id === product.id).stock, Number(product.stock), 'cancelling returns the stock');
  assert.equal(data.customers.find((item) => item.id === customer.id).value, customerAfter.value - order.total);

  const again = await api(env.base, `/orders/${order.id}/status`, { method: 'POST', token, body: { status: 'Processing' } });
  assert.equal(again.status, 409, 'a cancelled order is final');
});

test('short stock holds an order until a received purchase request releases it', async (t) => {
  const env = await startTestApp();
  t.after(env.cleanup);
  const owner = await login(env.base);
  let data = await bootstrap(env, owner.token);
  const product = data.products.find((item) => item.id === env.fixtures.zeroStockProductId);
  const held = await api(env.base, '/orders', { method: 'POST', token: owner.token, body: { customer: data.customers[0].id, items: [[product.id, 4]] } });
  assert.equal(held.status, 201, held.text);
  assert.equal(held.body.data.status, 'On hold');
  const confirmEarly = await api(env.base, `/orders/${held.body.data.id}/status`, { method: 'POST', token: owner.token, body: { status: 'Confirmed' } });
  assert.equal(confirmEarly.status, 409);

  const inventory = await loginAs(env, data, 'inventory');
  const request = await api(env.base, '/purchase-requests', {
    method: 'POST', token: inventory.token,
    body: { supplier: product.supplier, lines: [{ productId: product.id, quantity: 10 }], status: 'Approved' }
  });
  assert.equal(request.status, 201, request.text);
  assert.equal(request.body.data.status, 'Pending approval', 'clients cannot pre-approve a request');
  assert.ok(request.body.data.total > 0, 'the total is estimated from product cost');

  const selfApprove = await api(env.base, `/purchase-requests/${request.body.data.id}/receive`, { method: 'POST', token: inventory.token, body: {} });
  assert.equal(selfApprove.status, 409, 'a request must be approved before it is received');

  const manager = await loginAs(env, data, 'manager');
  const rejectWithoutReason = await api(env.base, `/purchase-requests/${request.body.data.id}/approve`, { method: 'POST', token: manager.token, body: { approved: false } });
  assert.equal(rejectWithoutReason.status, 400);
  const approved = await api(env.base, `/purchase-requests/${request.body.data.id}/approve`, { method: 'POST', token: manager.token, body: { approved: true } });
  assert.equal(approved.status, 200, approved.text);
  assert.equal(approved.body.data.status, 'Approved');

  const received = await api(env.base, `/purchase-requests/${request.body.data.id}/receive`, { method: 'POST', token: inventory.token, body: {} });
  assert.equal(received.status, 200, received.text);
  assert.equal(received.body.data.status, 'Received');
  assert.deepEqual(received.body.data.releasedOrders, [held.body.data.id]);

  data = await bootstrap(env, owner.token);
  assert.equal(data.orders.find((order) => order.id === held.body.data.id).status, 'Confirmed');
  assert.equal(data.products.find((item) => item.id === product.id).stock, 6, '10 received minus 4 for the released order');
});

test('payments respect invoice balances and update the order', async (t) => {
  const env = await startTestApp();
  t.after(env.cleanup);
  const { token } = await login(env.base);
  const data = await bootstrap(env, token);
  const product = data.products.find((item) => Number(item.stock) >= 5);
  const order = (await api(env.base, '/orders', { method: 'POST', token, body: { customer: data.customers[2].id, items: [[product.id, 1]] } })).body.data;

  const wrongCustomer = await api(env.base, '/invoices', { method: 'POST', token, body: { customer: data.customers[3].id, order: order.id, due: futureDate(10) } });
  assert.equal(wrongCustomer.status, 400);
  const invoice = await api(env.base, '/invoices', { method: 'POST', token, body: { order: order.id, total: 1, due: futureDate(10) } });
  assert.equal(invoice.status, 201, invoice.text);
  assert.equal(invoice.body.data.total, order.total, 'an order invoice always bills the order total');
  const duplicate = await api(env.base, '/invoices', { method: 'POST', token, body: { order: order.id, due: futureDate(10) } });
  assert.equal(duplicate.status, 409);

  const over = await api(env.base, '/payments', { method: 'POST', token, body: { invoice: invoice.body.data.id, amount: order.total + 1, reference: 'slip 1' } });
  assert.equal(over.status, 400);
  const noReference = await api(env.base, '/payments', { method: 'POST', token, body: { invoice: invoice.body.data.id, amount: 1 } });
  assert.equal(noReference.status, 400);

  const part = await api(env.base, '/payments', { method: 'POST', token, body: { invoice: invoice.body.data.id, amount: 10, reference: 'slip 2', method: 'Cash' } });
  assert.equal(part.status, 201, part.text);
  assert.equal(part.body.data.status, 'Recorded (unverified)');
  let after = await bootstrap(env, token);
  assert.equal(after.invoices.find((item) => item.id === invoice.body.data.id).status, 'Partially paid');
  assert.equal(after.orders.find((item) => item.id === order.id).pay, 'Partially paid');

  const unverifiable = await api(env.base, `/payments/${part.body.data.id}/verify`, { method: 'POST', token, body: { provider: 'paystack', reference: 'PSK_1' } });
  assert.equal(unverifiable.status, 409, 'verification needs a connected payment provider');

  const rest = await api(env.base, '/payments', { method: 'POST', token, body: { invoice: invoice.body.data.id, amount: order.total - 10, reference: 'slip 3' } });
  assert.equal(rest.status, 201, rest.text);
  after = await bootstrap(env, token);
  assert.equal(after.invoices.find((item) => item.id === invoice.body.data.id).status, 'Paid');
  assert.equal(after.orders.find((item) => item.id === order.id).pay, 'Paid');
  const paidAgain = await api(env.base, '/payments', { method: 'POST', token, body: { invoice: invoice.body.data.id, amount: 1, reference: 'slip 4' } });
  assert.equal(paidAgain.status, 409);
});

test('invited people sign in with their temporary password and roles cannot be escalated', async (t) => {
  const env = await startTestApp();
  t.after(env.cleanup);
  const owner = await login(env.base);
  const data = await bootstrap(env, owner.token);
  const email = `new.person.${Date.now()}@example.test`;
  const invite = await api(env.base, '/employees/invite', { method: 'POST', token: owner.token, body: { email, role: 'support', department: 'd3' } });
  assert.equal(invite.status, 201, invite.text);
  const duplicate = await api(env.base, '/employees/invite', { method: 'POST', token: owner.token, body: { email, role: 'sales' } });
  assert.equal(duplicate.status, 409, 'an email can only belong to one account');

  const signIn = await api(env.base, '/auth/login', { method: 'POST', body: { email, password: invite.body.data.temporaryPassword } });
  assert.equal(signIn.status, 200, signIn.text);
  assert.equal(signIn.body.data.user.mustChangePassword, true);
  const refreshed = await bootstrap(env, owner.token);
  assert.equal(refreshed.employees.find((item) => item.id === invite.body.data.id).status, 'active');

  const admin = await loginAs(env, data, 'admin');
  const grantAdmin = await api(env.base, '/employees/invite', { method: 'POST', token: admin.token, body: { email: `admin.${Date.now()}@example.test`, role: 'admin' } });
  assert.equal(grantAdmin.status, 403, 'only the owner can create administrators');
  const ownerId = data.employees.find((item) => item.role === 'owner').id;
  const lockOut = await api(env.base, `/employees/${ownerId}/deactivate`, { method: 'POST', token: admin.token, body: { active: false } });
  assert.equal(lockOut.status, 403);

  const weak = await api(env.base, '/auth/register', { method: 'POST', body: { businessName: 'Weak', name: 'Weak Owner', email: `weak.${Date.now()}@example.test`, password: 'short' } });
  assert.equal(weak.status, 400);
  const taken = await api(env.base, '/auth/register', { method: 'POST', body: { businessName: 'Taken', name: 'Taken Owner', email: env.fixtures.ownerEmail, password: env.fixtures.newPassword } });
  assert.equal(taken.status, 409);
});

test('each role only receives the data it may read', async (t) => {
  const env = await startTestApp();
  t.after(env.cleanup);
  const owner = await login(env.base);
  const data = await bootstrap(env, owner.token);
  const sales = await loginAs(env, data, 'sales');
  const salesData = await bootstrap(env, sales.token);
  assert.equal(salesData.invoices.length, 0);
  assert.equal(salesData.payments.length, 0);
  assert.equal(salesData.audit.length, 0);
  assert.equal(salesData.approvals.length, 0);
  assert.ok(salesData.orders.length > 0);
  assert.ok(salesData.employees.every((employee) => employee.email === undefined), 'colleague contact details are not sent');
  assert.ok(salesData.sessions.every((session) => session.tokenHash === undefined));

  const notification = data.notifications.find((item) => item.recipientId && item.recipientId !== sales.user.employeeId);
  if (notification) {
    const foreign = await api(env.base, `/notifications/${notification.id}`, { method: 'PATCH', token: sales.token, body: { unread: false } });
    assert.equal(foreign.status, 404, 'people cannot change notifications addressed to someone else');
  }
  const finance = await loginAs(env, data, 'finance');
  const auditExport = await api(env.base, '/analytics/export/auditLogs', { token: finance.token });
  assert.equal(auditExport.status, 403, 'exports follow the read permission of the data');
});

test('expenses above the threshold wait for approval and the approval carries them out', async (t) => {
  const env = await startTestApp();
  t.after(env.cleanup);
  const owner = await login(env.base);
  const data = await bootstrap(env, owner.token);
  const finance = await loginAs(env, data, 'finance');
  const expense = await api(env.base, '/expenses', { method: 'POST', token: finance.token, body: { amount: 2500, category: 'Rent', description: 'Warehouse rent', status: 'Approved' } });
  assert.equal(expense.status, 201, expense.text);
  assert.equal(expense.body.data.status, 'Pending approval', 'the server decides whether approval is needed');
  const approvalId = expense.body.data.approvalId;
  assert.ok(approvalId);
  const decision = await api(env.base, `/approvals/${approvalId}/decide`, { method: 'POST', token: owner.token, body: { decision: 'approve' } });
  assert.equal(decision.status, 200, decision.text);
  const after = await bootstrap(env, owner.token);
  assert.equal(after.expenses.find((item) => item.id === expense.body.data.id).status, 'Approved');
  const small = await api(env.base, '/expenses', { method: 'POST', token: finance.token, body: { amount: 50, category: 'Other', description: 'Stamps' } });
  assert.equal(small.body.data.status, 'Approved');
});

test('workflows honour approval, run their actions once approved and record statistics', async (t) => {
  const env = await startTestApp();
  t.after(env.cleanup);
  const { token } = await login(env.base);
  const data = await bootstrap(env, token);
  const workflow = await api(env.base, '/workflows', {
    method: 'POST', token,
    body: {
      name: 'Large order follow-up', active: true, approval: true, runs: 99,
      conditions: [{ field: 'total', operator: 'greaterThan', value: 'GHS 1' }],
      actions: [{ type: 'create_task', title: 'Create a task: credit check', target: 'owner', taskTitle: 'Credit check' }]
    }
  });
  assert.equal(workflow.status, 201, workflow.text);
  assert.equal(workflow.body.data.runs, 0, 'run statistics are owned by the engine');
  await api(env.base, '/workflow-triggers', { method: 'POST', token, body: { workflowId: workflow.body.data.id, trigger: 'order.created' } });

  const product = data.products.find((item) => Number(item.stock) >= 5);
  const order = await api(env.base, '/orders', { method: 'POST', token, body: { customer: data.customers[0].id, items: [[product.id, 1]] } });
  assert.equal(order.status, 201);
  await until(async () => (await env.app.queue.runOnce()) > 0 || false, 2000);

  let after = await bootstrap(env, token);
  const execution = after.executions.find((item) => item.workflowId === workflow.body.data.id);
  assert.ok(execution, 'the order created event ran the workflow');
  assert.equal(execution.result, 'Awaiting approval');
  const approval = after.approvals.find((item) => item.id === execution.approvalId);
  assert.equal(approval.status, 'Pending');
  assert.ok(!after.tasks.some((task) => task.workflowId === workflow.body.data.id), 'nothing runs before approval');

  const decided = await api(env.base, `/approvals/${approval.id}/decide`, { method: 'POST', token, body: { decision: 'approve' } });
  assert.equal(decided.status, 200, decided.text);
  after = await bootstrap(env, token);
  assert.ok(after.tasks.some((task) => task.workflowId === workflow.body.data.id && /Credit check/.test(task.title)));
  assert.equal(after.executions.find((item) => item.id === execution.id).result, 'Success');
  assert.equal(after.workflows.find((item) => item.id === workflow.body.data.id).runs, 1);
});

test('the scheduler marks overdue tasks and invoices and computes dashboards from records', async (t) => {
  const env = await startTestApp();
  t.after(env.cleanup);
  const { token } = await login(env.base);
  const data = await bootstrap(env, token);
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const task = await api(env.base, '/tasks', { method: 'POST', token, body: { title: 'Call supplier', who: data.employees[0].id, dueDate: futureDate(2) } });
  assert.equal(task.status, 201, task.text);
  assert.equal(task.body.data.overdue, false);
  const badDate = await api(env.base, '/tasks', { method: 'POST', token, body: { title: 'Bad date', due: 'sometime soon' } });
  assert.equal(badDate.status, 400);
  // Move the due date into the past directly in the store to simulate time passing.
  await env.app.store.update('tasks', task.body.data.id, { dueDate: yesterday }, { businessId: env.fixtures.businessId });
  await env.app.store.update('invoices', env.fixtures.invoiceId, { dueDate: yesterday, due: yesterday, status: 'Unpaid' }, { businessId: env.fixtures.businessId });

  await env.app.scheduler.tick();
  const after = await bootstrap(env, token);
  assert.equal(after.tasks.find((item) => item.id === task.body.data.id).overdue, true);
  assert.equal(after.invoices.find((item) => item.id === env.fixtures.invoiceId).status, 'Overdue');

  const product = data.products.find((item) => Number(item.stock) >= 5);
  const order = (await api(env.base, '/orders', { method: 'POST', token, body: { customer: data.customers[0].id, items: [[product.id, 2]] } })).body.data;
  const overview = await api(env.base, '/analytics/overview?range=7d', { token });
  assert.equal(overview.status, 200);
  assert.ok(overview.body.data.totalSales >= order.total, 'sales come from recorded orders');
  const latest = await bootstrap(env, token);
  assert.equal(latest.sales30.length, 30);
  assert.ok(latest.sales30.at(-1) >= order.total);
});

test('AI agents answer inbound messages from records and hand sensitive ones to a person', async (t) => {
  const env = await startTestApp({ env: { WEBHOOK_SECRET: 'logic-secret', WEBHOOK_SECRET_WHATSAPP: 'logic-secret' } });
  t.after(env.cleanup);
  const { token, businessId } = await login(env.base);
  const data = await bootstrap(env, token);
  const product = data.products.find((item) => Number(item.stock) > 0);

  let nonce = 0;
  const send = async (from, text) => {
    const timestamp = String(Date.now());
    const raw = JSON.stringify({ businessId, entry: [{ changes: [{ value: { messages: [{ id: `in_${from}_${nonce}`, from, name: 'Logic Customer', text, timestamp } ] } }] }] });
    const signature = createHmac('sha256', 'logic-secret').update(`${timestamp}.${raw}`).digest('hex');
    nonce++;
    const response = await fetch(`${env.base}/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-nexora-timestamp': timestamp, 'x-nexora-nonce': `logic-${nonce}`, 'x-nexora-signature': signature },
      body: raw
    });
    assert.equal(response.status, 201, await response.text());
  };

  await send('+233200000001', `Hello, is ${product.name} available and how much is it?`);
  const answered = await until(async () => {
    const current = await bootstrap(env, token);
    const conversation = current.conversations.find((item) => item.messages.some((m) => /Hello, is/.test(m.text || '')));
    return conversation && conversation.messages.find((m) => m.ai) ? conversation : null;
  });
  assert.ok(answered, 'the support agent replied');
  const reply = answered.messages.find((m) => m.ai);
  assert.match(reply.text, new RegExp(product.name));
  assert.equal(answered.handler, 'ai');

  await send('+233200000002', 'The chair you delivered is broken and I want a refund now');
  const escalated = await until(async () => {
    const current = await bootstrap(env, token);
    const conversation = current.conversations.find((item) => item.messages.some((m) => /broken/.test(m.text || '')));
    return conversation && conversation.escalated ? conversation : null;
  });
  assert.ok(escalated, 'the refund request was escalated');
  assert.equal(escalated.handler, 'human');
  assert.ok(escalated.assignee, 'someone who can reply was assigned');
  assert.ok(escalated.messages.some((m) => m.dir === 'event' && /escalated/.test(m.text)));

  const agentReply = await api(env.base, `/agents/support/run`, { method: 'POST', token, body: { prompt: 'Summarise', conversationId: escalated.id } });
  assert.equal(agentReply.status, 201);
  const blocked = await env.app.router.modules.communication.reply(
    { businessId, employeeId: data.employees[0].id, role: 'owner', userId: '', sessionId: '', ip: '', userAgent: '' },
    escalated.id, 'Agent reply after takeover', 'support'
  ).then(() => 'sent', (error) => error.message);
  assert.match(blocked, /taken over/, 'agents never reply after a person takes over');
});
