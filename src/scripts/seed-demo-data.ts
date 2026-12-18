import type { CollectionName, Context } from "../core/types.js";
import { FileStore } from "../core/store.js";
import { isProduction } from "../core/config.js";
import { buildDemoRecords } from "../core/demo-data.js";

async function main(): Promise<void> {
  if (isProduction() || process.env.DATA_STORE === 'postgres') throw new Error('This helper only seeds an explicitly selected local file-store workspace.');
  const businessId = String(process.argv[2] || '').trim();
  if (!businessId) throw new Error('Usage: npm run seed:demo -- <workspace-id> [50|1000]');
  const target = Number(process.argv[3] || 1000);
  if (target !== 50 && target !== 1000) throw new Error('Choose a target of 50 or 1000 records.');
  const store = new FileStore();
  await store.init();
  const ctx = { businessId, employeeId: '', role: 'owner', userId: '', sessionId: '', ip: 'local-seed', userAgent: 'local-seed' } as Context;
  const business = await store.get<Record<string, unknown>>('businesses', businessId);
  if (!business) throw new Error(`Workspace ${businessId} was not found in the local file store.`);
  const owner = (await store.list<Record<string, unknown>>('employees', undefined, ctx)).find((row) => row.role === 'owner');
  if (!owner) throw new Error(`Workspace ${businessId} has no owner employee to attribute sample records to.`);
  ctx.employeeId = String(owner.id);
  const collections: CollectionName[] = ['customers', 'products', 'orders', 'invoices', 'payments', 'expenses'];
  const existing = new Map<CollectionName, Record<string, unknown>[]>();
  for (const collection of collections) {
    const records = await store.list<Record<string, unknown>>(collection, undefined, ctx);
    if (records.some((record) => record.demoSample !== true)) throw new Error(`Workspace contains non-sample ${collection}; refusing to mix demo data with business records.`);
    existing.set(collection, records);
  }
  const rows = buildDemoRecords(ctx.employeeId, target);
  const missing = rows.filter(({ collection, record }) => !existing.get(collection)?.some((current) => current.id === record.id));
  await store.transaction(async () => {
    for (const row of missing) await store.insert(row.collection, row.record, ctx);
    const customers = await store.list<Record<string, unknown>>('customers', (row) => row.demoSample === true, ctx);
    const orders = await store.list<Record<string, unknown>>('orders', (row) => row.demoSample === true, ctx);
    for (const customer of customers) {
      const related = orders.filter((order) => order.customer === customer.id && !['Cancelled', 'Draft'].includes(String(order.status)));
      await store.update('customers', String(customer.id), {
        orders: related.length,
        value: related.reduce((sum, order) => sum + (Number(order.total) || 0), 0)
      }, ctx);
    }
  });
  const counts = Object.fromEntries(collections.map((collection) => [collection, (existing.get(collection) || []).length + missing.filter((row) => row.collection === collection).length]));
  console.log(`Seeded ${missing.length} records; ${rows.length} linked sample records now exist in ${String(business.name || businessId)} (${businessId}).`);
  console.log(JSON.stringify(counts));
  await store.close();
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
