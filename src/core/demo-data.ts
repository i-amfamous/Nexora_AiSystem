import type { CollectionName } from './types.js';

export type DemoRow = { collection: CollectionName; record: Record<string, unknown> };

const baseCustomers = [
  ['Ama Ofori', 'ama.ofori@example.test', 'Accra'], ['Kojo Mensah', 'kojo.mensah@example.test', 'Tema'],
  ['Akosua Boateng', 'akosua.boateng@example.test', 'East Legon'], ['Yaw Asante', 'yaw.asante@example.test', 'Madina'],
  ['Abena Owusu', 'abena.owusu@example.test', 'Osu'], ['Kofi Agyeman', 'kofi.agyeman@example.test', 'Adenta'],
  ['Esi Addo', 'esi.addo@example.test', 'Spintex'], ['Kwame Frimpong', 'kwame.frimpong@example.test', 'Dansoman']
];
const baseProducts: [string, string, number, number][] = [
  ['Business card design', 'DES-001', 250, 90], ['A4 colour prints (100)', 'PRT-002', 480, 75],
  ['Pull-up banner', 'BAN-003', 650, 28], ['Branded T-shirt', 'APP-004', 180, 110],
  ['Outdoor sign board', 'SIG-005', 1250, 16], ['Vinyl sticker pack', 'STK-006', 120, 140],
  ['Company brochure (50)', 'BRH-007', 780, 34], ['Logo design package', 'LOG-008', 950, 22]
];
const baseTotals = [2500, 1800, 1200, 1000, 350, 4200, 750, 3100];
const basePaid = [2500, 1800, 1200, 1000, 350, 0, 750, 300];
const cities = ['Accra', 'Tema', 'East Legon', 'Madina', 'Osu', 'Adenta', 'Spintex', 'Dansoman', 'Kasoa', 'Kumasi', 'Cape Coast', 'Tamale'];
const firstNames = ['Ama', 'Kojo', 'Akosua', 'Yaw', 'Abena', 'Kofi', 'Esi', 'Kwame', 'Adwoa', 'Nana', 'Efua', 'Kwabena', 'Afia', 'Kwaku', 'Mabel', 'Daniel'];
const surnames = ['Ofori', 'Mensah', 'Boateng', 'Asante', 'Owusu', 'Agyeman', 'Addo', 'Frimpong', 'Amoah', 'Appiah', 'Sarpong', 'Annan', 'Tetteh', 'Arthur', 'Quaye', 'Badu'];
const categories = ['Design', 'Print', 'Signage', 'Apparel', 'Packaging', 'Stationery', 'Marketing', 'Digital'];
const expenseCategories = ['Printing supplies', 'Delivery and transport', 'Internet and utilities', 'Marketing', 'Equipment repair', 'Packaging', 'Software subscription', 'Workshop rent', 'Fuel', 'Office supplies', 'Professional services', 'Bank charges'];

function day(offset: number): string {
  const value = new Date();
  value.setUTCHours(12, 0, 0, 0);
  value.setUTCDate(value.getUTCDate() + offset);
  return value.toISOString().slice(0, 10);
}

function displayDate(value: string): string {
  const [year, month, date] = value.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, date, 12)).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

function sequence(prefix: string, index: number): string {
  return `${prefix}-${String(index + 1).padStart(3, '0')}`;
}

/** Deterministic, linked sample rows. Registration uses the 50-row set; the
 * local seeder can request the 1,000-row set for a populated workspace. */
export function buildDemoRecords(employeeId: string, target = 50): DemoRow[] {
  if (target !== 50 && target !== 1000) throw new Error('Sample data target must be 50 or 1000 records.');
  const sizes = target === 50
    ? { customers: 8, products: 8, orders: 8, invoices: 8, payments: 9, expenses: 9 }
    : { customers: 150, products: 100, orders: 250, invoices: 200, payments: 150, expenses: 150 };
  const rows: DemoRow[] = [];
  const add = (collection: CollectionName, record: Record<string, unknown>) => rows.push({ collection, record: { ...record, demoSample: true } });

  for (let i = 0; i < sizes.customers; i++) {
    const base = baseCustomers[i];
    const name = base ? base[0] : `${firstNames[Math.floor(i / surnames.length) % firstNames.length]} ${surnames[i % surnames.length]}`;
    const email = base ? base[1] : `customer${String(i + 1).padStart(3, '0')}@example.test`;
    const city = base ? base[2] : cities[(i * 5) % cities.length];
    add('customers', {
      id: `demo-customer-${i + 1}`, name, email,
      phone: base ? `+233 20 000 00${String(i + 1).padStart(2, '0')}` : `+233 20 ${String(100 + i).slice(-3)} ${String(1000 + i).slice(-4)}`,
      city, company: ['Adom Foods', 'Mensah Ventures', 'Boateng Consult', 'Asante Electricals'][i % 4],
      tags: [i % 2 ? 'Returning' : 'New', 'Sample'], since: displayDate(day(-90 + (i * 7) % 180)), owner: employeeId,
      value: 0, orders: 0, last: displayDate(day(-(i % 30)))
    });
  }

  for (let i = 0; i < sizes.products; i++) {
    const base = baseProducts[i];
    const category = base ? categories[i % categories.length] : categories[(i * 3) % categories.length];
    const name = base ? base[0] : `${category} item ${String(i + 1).padStart(3, '0')}`;
    const sku = base ? base[1] : `${category.slice(0, 3).toUpperCase()}-${String(i + 1).padStart(3, '0')}`;
    const price = base ? base[2] : 120 + (i * 137) % 4800;
    const stock = base ? base[3] : 8 + (i * 17) % 180;
    add('products', {
      id: `demo-product-${i + 1}`, name, sku, cat: category, price, cost: Math.round(price * 0.48),
      stock, threshold: 12 + i % 9, sold30: 4 + (i * 13) % 95,
      description: `Sample catalogue item: ${name}`
    });
  }

  const totals: number[] = [];
  const orderCustomers: string[] = [];
  for (let i = 0; i < sizes.orders; i++) {
    const customerIndex = i % sizes.customers;
    const productIndex = i % sizes.products;
    const product = baseProducts[productIndex] || null;
    const price = product ? product[2] : 120 + (productIndex * 137) % 4800;
    const total = i < baseTotals.length ? baseTotals[i] : 250 + (i * 613) % 12500;
    const quantity = Math.max(1, Math.floor(total / price));
    const unitPrice = Math.round(total / quantity * 100) / 100;
    const productId = `demo-product-${productIndex + 1}`;
    const customerId = `demo-customer-${customerIndex + 1}`;
    const orderId = sequence('DEMO-ORD', i);
    const offset = -(i % 89);
    const createdAt = new Date(`${day(offset)}T10:00:00.000Z`).toISOString();
    totals.push(total);
    orderCustomers.push(customerId);
    add('orders', {
      id: orderId, customer: customerId, date: displayDate(day(offset)), createdAt, updatedAt: createdAt,
      items: [[productId, quantity]], lines: [{ productId, name: product ? product[0] : `Sample item ${productIndex + 1}`, quantity, unitPrice, lineTotal: total }],
      status: i < 8 ? ['Delivered', 'Delivered', 'Processing', 'Delivered', 'Confirmed', 'On hold', 'Delivered', 'Processing'][i] : ['Delivered', 'Confirmed', 'Processing', 'Out for delivery', 'On hold'][i % 5],
      nextStatuses: [], pay: i < basePaid.length && basePaid[i] >= total ? 'Paid' : 'Unpaid',
      by: employeeId, channel: ['webchat', 'email', 'whatsapp', 'instagram'][i % 4], total, currency: 'GHS',
      stockHeld: false, stockApplied: false, aiDraft: false, history: []
    });
  }

  const paymentSpecs: [number, number][] = [[0, 2500], [1, 1600], [1, 200], [2, 1200], [3, 600], [3, 400], [4, 350], [6, 750], [7, 300]];
  if (target === 1000) {
    for (let invoiceIndex = 8; invoiceIndex < 149; invoiceIndex++) {
      const amount = Math.round(totals[invoiceIndex] * (0.3 + ((invoiceIndex * 19) % 45) / 100));
      paymentSpecs.push([invoiceIndex, amount]);
    }
  }
  const invoicePaid = Array.from({ length: sizes.invoices }, () => 0);
  paymentSpecs.forEach(([invoiceIndex, amount]) => { invoicePaid[invoiceIndex] += amount; });
  for (let i = 0; i < sizes.invoices; i++) {
    const order = rows.find((row) => row.collection === 'orders' && row.record.id === sequence('DEMO-ORD', i));
    if (order) order.record.pay = invoicePaid[i] >= totals[i] ? 'Paid' : invoicePaid[i] > 0 ? 'Partially paid' : 'Unpaid';
  }

  for (let i = 0; i < sizes.invoices; i++) {
    const total = totals[i];
    const issuedDate = day(-(i % 89) + 1);
    const dueDate = i < 8 ? day(i === 0 ? -12 : i === 5 ? -3 : 14 + i) : day(i % 4 === 0 ? -1 - i % 20 : 14 + i % 20);
    const paid = invoicePaid[i];
    const status = paid >= total ? 'Paid' : dueDate < day(0) ? 'Overdue' : paid ? 'Partially paid' : 'Unpaid';
    add('invoices', {
      id: sequence('DEMO-INV', i), customer: orderCustomers[i], order: sequence('DEMO-ORD', i), total, paid, status,
      currency: 'GHS', issued: displayDate(issuedDate), issuedDate, due: displayDate(dueDate), dueDate,
      createdAt: `${issuedDate}T10:00:00.000Z`, updatedAt: `${issuedDate}T10:00:00.000Z`, history: []
    });
  }

  paymentSpecs.forEach(([invoiceIndex, amount], i) => {
    const when = new Date(`${day(-18 + i % 30)}T14:00:00.000Z`).toISOString();
    add('payments', {
      id: sequence('DEMO-PAY', i), invoice: sequence('DEMO-INV', invoiceIndex), customer: orderCustomers[invoiceIndex],
      amount, currency: 'GHS', method: ['Mobile money', 'Bank transfer', 'Card'][i % 3],
      status: i === 4 ? 'Manually recorded' : 'Verified', type: 'Payment', verified: i !== 4,
      verifiedBy: i === 4 ? '' : 'Sample payment provider', verifiedAt: i === 4 ? '' : when,
      recordedBy: employeeId, ref: `DEMO-REF-${String(i + 1).padStart(4, '0')}`, when, date: when.slice(0, 10)
    });
  });

  for (let i = 0; i < sizes.customers; i++) {
    const customerOrders = totals.filter((_, orderIndex) => orderCustomers[orderIndex] === `demo-customer-${i + 1}`);
    const customer = rows.find((row) => row.collection === 'customers' && row.record.id === `demo-customer-${i + 1}`);
    if (customer) {
      customer.record.orders = customerOrders.length;
      customer.record.value = customerOrders.reduce((sum, amount) => sum + amount, 0);
    }
  }

  const expenseRows: [string, number][] = [
    ['Printing supplies', 680], ['Delivery and transport', 240], ['Internet and utilities', 320],
    ['Marketing', 920], ['Equipment repair', 450], ['Packaging', 185], ['Software subscription', 390],
    ['Workshop rent', 2100], ['Fuel', 275]
  ];
  for (let i = 0; i < sizes.expenses; i++) {
    const [category, amount] = expenseRows[i] || [expenseCategories[i % expenseCategories.length], 150 + (i * 281) % 6000];
    add('expenses', {
      id: sequence('DEMO-EXP', i), category, cat: category,
      description: `Sample ${category.toLowerCase()} expense for the business`, desc: `Sample ${category.toLowerCase()} expense`,
      amount, date: day(-(i * 3) % 90), by: employeeId, status: i % 19 === 0 ? 'Pending approval' : 'Approved'
    });
  }

  if (rows.length !== target) throw new Error(`Expected ${target} sample records, generated ${rows.length}`);
  return rows;
}
