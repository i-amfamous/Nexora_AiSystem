/* Views: sign in, overview, inbox, customers. */
(function () {
  var A = App, esc = UI.esc, money = UI.money;

  /* Defensive helpers: lookups and collections may be empty until bootstrap arrives. */
  function nm(row, fallback) { return row && row.name ? row.name : (fallback || 'Unknown'); }
  function arr(value) { return Array.isArray(value) ? value : []; }
  function channelName(key) {
    var ch = NX.channels && NX.channels[key];
    return ch && ch.name ? ch.name : 'Unknown channel';
  }

  /* ================= Auth ================= */
  A.views.auth = function (r) {
    var mode = r.sub || 'login';
    var side = '<div class="auth-side">' +
      '<div class="row" style="gap:10px"><span class="brand-mark">N</span><span class="brand-name" style="color:#fff">NEXORA</span></div>' +
      '<div><h1>A smart way to run business.</h1><p>Customers, conversations, orders, stock, money and your team, in one workspace your whole business shares.</p>' +
      '<ul class="auth-points">' +
        '<li>' + icon('inbox', 'i-s') + '<span>Every WhatsApp, email and chat message in one inbox, with AI agents that hand over to your staff when it matters.</span></li>' +
        '<li>' + icon('shield', 'i-s') + '<span>Refunds, payments and permission changes always wait for a person to approve.</span></li>' +
        '<li>' + icon('layers', 'i-s') + '<span>Built-in inventory, sales and finance. No other software required to get started.</span></li>' +
      '</ul></div>' +
      '<div class="platforms"><span>' + icon('globe', 'i-s') + 'Web</span><span>' + icon('monitor', 'i-s') + 'Windows</span><span>' + icon('monitor', 'i-s') + 'macOS</span></div></div>';
    var form;
    if (mode === 'register') {
      form = '<form class="auth-form" id="auth-form" novalidate style="width:460px">' +
        '<div><h2>Register your business</h2><p class="muted mt-8">You will be the business owner of this workspace. You can invite your team next.</p></div>' +
        '<div class="form-grid">' +
          UI.field({ label: 'Business name', name: 'businessName', required: true, placeholder: 'Your registered business name', span: true }) +
          UI.field({ label: 'Your full name', name: 'name', required: true }) +
          UI.field({ label: 'Work email', name: 'email', type: 'email', required: true, err: 'Enter a valid email address, for example name@company.com.' }) +
          UI.field({ label: 'Phone', name: 'phone', type: 'tel', required: true, placeholder: '+233 24 000 0000' }) +
          UI.field({ label: 'Password', name: 'password', type: 'password', required: true, hint: 'At least 10 characters.', err: 'Use at least 10 characters.' }) +
          UI.field({ label: 'Currency', name: 'currency', type: 'select', options: [['GHS', 'Ghana cedi (GHS)'], ['USD', 'US dollar (USD)'], ['NGN', 'Nigerian naira (NGN)']], value: 'GHS', required: true }) +
          UI.field({ label: 'Time zone', name: 'timezone', type: 'select', options: ['Africa/Accra (GMT+0)', 'Africa/Lagos (GMT+1)', 'Europe/London (GMT+0)'], value: 'Africa/Accra (GMT+0)', required: true }) +
          UI.field({ label: 'Business address', name: 'address', span: true, placeholder: 'Street, city, region' }) +
        '</div>' +
        '<label class="check small"><input type="checkbox" required id="terms"><span class="muted">I agree to the Terms of Service and Privacy Policy.</span></label>' +
        '<button class="btn primary" type="submit" style="height:40px">Create workspace</button>' +
        '<p class="small muted" style="text-align:center">Already have an account? <a href="#/auth/login">Sign in</a></p></form>';
    } else if (mode === 'forgot') {
      form = '<form class="auth-form" id="auth-form" novalidate>' +
        '<div><h2>Reset your password</h2><p class="muted mt-8">Enter the email you sign in with. We will send a link that expires in 30 minutes.</p></div>' +
        UI.field({ label: 'Email', name: 'email', type: 'email', required: true, err: 'Enter the email address on your account.' }) +
        '<button class="btn primary" type="submit" style="height:40px">Send reset link</button>' +
        '<p class="small muted" style="text-align:center"><a href="#/auth/login">Back to sign in</a></p></form>';
    } else if (mode === 'reset') {
      var resetToken = (r.query && r.query.token) || '';
      form = '<form class="auth-form" id="auth-form" novalidate>' +
        '<div><h2>Choose a new password</h2><p class="muted mt-8">' + (resetToken ? 'Enter a new password for your Nexora account.' : 'This link is missing its reset token. Request a new link from the sign-in page.') + '</p></div>' +
        UI.field({ label: 'New password', name: 'password', type: 'password', required: true, hint: 'At least 10 characters.', err: 'Use at least 10 characters.' }) +
        '<button class="btn primary" type="submit" style="height:40px"' + (resetToken ? '' : ' disabled') + '>Set new password</button>' +
        '<p class="small muted" style="text-align:center"><a href="#/auth/login">Back to sign in</a></p></form>';
    } else {
      form = '<form class="auth-form" id="auth-form" novalidate>' +
        '<div><h2>Sign in to Nexora</h2><p class="muted mt-8">Use the account your business invited you with.</p></div>' +
        UI.field({ label: 'Email', name: 'email', type: 'email', required: true, value: '', err: 'Enter a valid email address.' }) +
        '<div class="field"><div class="row between"><label for="pw">Password</label><a class="small" href="#/auth/forgot">Forgot password?</a></div><input id="pw" name="password" class="input" type="password" required value=""><span class="err">Enter your password.</span></div>' +
        '<label class="check small"><input type="checkbox" checked><span class="muted">Keep me signed in on this device</span></label>' +
        '<button class="btn primary" type="submit" style="height:40px">Sign in</button>' +
        '<p class="small muted" style="text-align:center">New to Nexora? <a href="#/auth/register">Register your business</a></p></form>';
    }
    document.getElementById('root').innerHTML = '<div class="auth">' + side + '<div class="auth-main">' + form + '</div></div>';
    var f = document.getElementById('auth-form');
    f.addEventListener('submit', async function (e) {
      e.preventDefault();
      var terms = f.querySelector('#terms');
      var pw = f.querySelector('input[type=password]');
      var ok = UI.validate(f);
      if ((mode === 'register' || mode === 'reset') && pw && pw.value.length < 10) { pw.closest('.field').classList.add('has-err'); ok = false; }
      if (mode === 'reset' && !(A.route().query || {}).token) { UI.toast('That reset link is invalid or expired. Request a new one.'); return; }
      if (terms && !terms.checked) { ok = false; terms.parentNode.style.color = 'var(--bad)'; }
      if (!ok) return;

      var value = function (name) {
        var el = f.querySelector('[name="' + name + '"]');
        return el ? String(el.value || '').trim() : '';
      };
      var submit = f.querySelector('button[type=submit]');
      if (submit) submit.disabled = true;

      try {
        if (mode === 'forgot') {
          await NXApi.request('POST', '/auth/password-reset/request', { email: value('email') });
          UI.toast('If that email has an account, a reset link is on its way.');
          location.hash = '#/auth/login';
          return;
        }

        if (mode === 'reset') {
          var token = (A.route().query || {}).token || '';
          await NXApi.request('POST', '/auth/password-reset/confirm', { token: token, password: value('password') });
          NXApi.clearToken();
          NXApi.stopRealtime();
          A.signedIn = false;
          A.identity = null;
          A.permissions = [];
          location.hash = '#/auth/login';
          UI.toast('Password updated. Please sign in again.');
          return;
        }

        if (mode === 'register') {
          await NXApi.register({
            businessName: value('businessName'),
            name: value('name'),
            email: value('email'),
            phone: value('phone'),
            password: value('password'),
            currency: value('currency') || 'GHS',
            timezone: value('timezone').split(' ')[0] || 'Africa/Accra',
            address: value('address')
          });
        } else {
          await NXApi.login(value('email'), value('password'));
        }

        var session = await NXApi.restoreSession();
        A.applyIdentity(session.me, session.context, session.permissions);
        NXApi.applyBootstrap(session.bootstrap);
        A.signedIn = true;
        location.hash = '#/overview';
        A.renderShell();
        A.render();
        NXApi.connectRealtime();
        UI.toast(mode === 'register' ? 'Workspace created. Invite your team from Employees.' : 'Signed in securely');
      } catch (error) {
        NXApi.clearToken();
        NXApi.stopRealtime();
        A.signedIn = false;
        UI.toast(error && error.message ? error.message : 'Could not complete sign in');
      } finally {
        if (submit) submit.disabled = false;
      }
    });
  };

  /* Median time from a customer's first message to the first reply, from recorded timestamps. */
  function firstResponse(conversations) {
    var waits = [];
    arr(conversations).forEach(function (c) {
      var msgs = arr(c && c.messages);
      var firstIn = null, reply = null;
      msgs.forEach(function (m) {
        var t = Date.parse(m && m.at);
        if (isNaN(t)) return;
        if (m.dir === 'in' && firstIn === null) firstIn = t;
        else if (m.dir === 'out' && firstIn !== null && reply === null && t >= firstIn) reply = t;
      });
      if (firstIn !== null && reply !== null) waits.push(reply - firstIn);
    });
    if (!waits.length) return 'None yet';
    waits.sort(function (a, b) { return a - b; });
    var s = Math.round(waits[Math.floor(waits.length / 2)] / 1000);
    return s < 60 ? s + 's' : s < 3600 ? Math.floor(s / 60) + 'm ' + (s % 60) + 's' : Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm';
  }

  /* Show stored ISO timestamps as a local time, and today's date only when needed. */
  function clock(value) {
    var raw = String(value || '');
    var t = /^\d{13}$/.test(raw) ? Number(raw) : /^\d{10}$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw);
    if (isNaN(t) || raw.length < 10) return raw;
    var d = new Date(t), now = new Date();
    var hm = ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
    return d.toDateString() === now.toDateString() ? hm : d.getDate() + ' ' + ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()] + ', ' + hm;
  }

  /* ================= Overview ================= */
  A.state.range = A.state.range || '30d';
  A.views.overview = function () {
    var me = NX.employee(A.me && A.me.emp);
    var meName = me && me.name ? String(me.name).split(' ')[0] : '';
    var hr = new Date().getHours();
    var greet = hr < 12 ? 'Good morning' : hr < 17 ? 'Good afternoon' : 'Good evening';
    var range = A.state.range;
    var mult = { today: 1, '7d': 7, '30d': 30, q: 90 }[range] || 30;
    // Daily series are calculated by the server from orders. The quarter uses the 90-day series.
    var salesSeries = mult > 30 ? arr(NX.sales90) : arr(NX.sales30).slice(-mult);
    var prevSeries = mult > 30 ? arr(NX.sales90prev) : arr(NX.sales30prev).slice(-mult);
    var since = new Date(); since.setHours(0, 0, 0, 0); since.setDate(since.getDate() - (mult - 1));
    var inRange = function (value) { var t = Date.parse(value); return !isNaN(t) && t >= since.getTime(); };
    var sales = salesSeries.reduce(function (a, b) { return a + b; }, 0);
    var prevSales = prevSeries.reduce(function (a, b) { return a + b; }, 0);
    var invoices = arr(NX.invoices);
    var openInvoices = invoices.filter(function (v) { return v && v.status !== 'Cancelled'; });
    var outstanding = openInvoices.reduce(function (a, v) { return a + Math.max(0, (Number(v.total) || 0) - (Number(v.paid) || 0)); }, 0);
    var overdueAmt = openInvoices.filter(function (v) { return v.status === 'Overdue'; }).reduce(function (a, v) { return a + Math.max(0, (Number(v.total) || 0) - (Number(v.paid) || 0)); }, 0);
    var ordersN = arr(NX.orders).filter(function (o) { return o && o.status !== 'Cancelled' && o.status !== 'Draft' && inRange(o.createdAt); }).length;
    var exp = arr(NX.expenses).filter(function (e) { return e && e.status !== 'Rejected' && inRange(e.date || e.createdAt); }).reduce(function (a, e) { return a + (Number(e.amount) || 0); }, 0);
    var conversations = arr(NX.conversations);
    var unanswered = conversations.filter(function (c) { return c && c.status !== 'Resolved' && c.unread; }).length;
    var lowStock = arr(NX.products).filter(function (p) { return p && p.stock <= p.threshold; });
    var outOfStock = lowStock.filter(function (p) { return p.stock === 0; }).length;
    var delta = prevSales ? ((sales - prevSales) / prevSales * 100) : null;
    var deltaHtml = delta === null ? 'No previous period data' : '<span class="' + (delta >= 0 ? 'up' : 'down') + '">' + (delta >= 0 ? '+' : '') + delta.toFixed(1) + '%</span> vs previous period';
    var rangeLabel = { today: 'today', '7d': 'last 7 days', '30d': 'last 30 days', q: 'this quarter' }[range];

    var kpis = '<section class="kpis" aria-label="Key figures">' +
      (A.can('sales') || A.can('finance') ? kpi('Total sales', money(sales, { dp: 0 }), deltaHtml) : '') +
      kpi('Orders created', String(ordersN), 'Confirmed or held, ' + rangeLabel) +
      (A.can('finance') ? kpi('Outstanding invoices', money(outstanding, { dp: 0 }), overdueAmt ? '<span class="down">' + money(overdueAmt, { dp: 0 }) + '</span> overdue' : 'No overdue balance') : kpi('Unanswered conversations', String(unanswered), 'Across all channels')) +
      (A.can('finance') ? kpi('Total expenses', money(exp, { dp: 0 }), 'Recorded ' + rangeLabel) : kpi('Low-stock products', String(lowStock.length), outOfStock ? outOfStock + ' out of stock' : 'None out of stock')) +
      '</section>';

    var months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    var labels = salesSeries.map(function (_, i) {
      var d = new Date();
      d.setDate(d.getDate() - (salesSeries.length - 1 - i));
      return d.getDate() + ' ' + months[d.getMonth()];
    });
    var salesChart = salesSeries.length
      ? UI.chart('ov-sales', { type: 'line', height: 340, title: 'Daily sales', labels: labels, series: [
        { name: 'This period', values: salesSeries, color: 'var(--series-1)' },
        { name: 'Previous period', values: prevSeries, color: 'var(--text-3)', dashed: true }
      ], tipFmt: function (v) { return money(v, { dp: 0 }); } })
      : UI.empty('No sales data yet', 'Daily sales appear here once orders are recorded.');
    var salesCard = '<section class="card"><div class="card-head flat"><div><h2>Sales</h2><div class="sub">Daily order value, ' + rangeLabel + ', from confirmed orders</div></div>' +
      UI.legend([{ name: 'This period', color: 'var(--series-1)', line: true }, { name: 'Previous period', color: 'var(--text-3)', line: true, dashed: true }]) + '</div>' +
      '<div class="card-body">' + salesChart + '</div></section>';

    var pending = arr(NX.approvals).filter(function (a) { return a && a.status === 'Pending'; });
    var escalated = conversations.filter(function (c) { return c && c.escalated; });
    var out = lowStock.filter(function (p) { return p.stock === 0; });
    var overdueTasks = arr(NX.tasks).filter(function (t) { return t && t.overdue && t.status !== 'Done'; });
    var failedRuns = arr(NX.executions).filter(function (x) { return x && x.result === 'Failed'; });
    var brokenChannels = arr(NX.integrations).filter(function (i) { return i && i.status === 'error'; });
    var attn = [];
    if (A.can('agents') && pending.length) attn.push({ icon: 'shield', tone: 'warn', title: pending.length + ' approvals waiting', meta: 'Review the pending actions', go: '#/agents/approvals' });
    if (A.can('inbox') && escalated.length) attn.push({ icon: 'hand', tone: 'ai', title: escalated.length + ' conversations escalated by AI', meta: 'Review in the inbox', go: '#/inbox' });
    if (A.can('inventory') && out.length) attn.push({ icon: 'inventory', tone: 'bad', title: out.length + ' products out of stock', meta: 'Review stock levels', go: '#/inventory' });
    if (overdueTasks.length) attn.push({ icon: 'clock', tone: 'bad', title: overdueTasks.length + ' tasks overdue', meta: 'Review assigned tasks', go: '#/tasks' });
    if (A.can('automation') && failedRuns.length) attn.push({ icon: 'automation', tone: 'bad', title: failedRuns.length + ' workflow runs failed', meta: 'Review the run history', go: '#/automation/history' });
    if (A.can('integrations') && brokenChannels.length) attn.push({ icon: 'integrations', tone: 'warn', title: brokenChannels.length + ' integrations need attention', meta: 'Review connection status', go: '#/integrations' });
    if (!attn.length) attn.push({ icon: 'shield', tone: 'good', title: 'Nothing needs attention', meta: 'No pending approvals, escalations or overdue work.', go: '#/overview' });
    var attnCard = '<section class="card"><div class="card-head"><div><h2>Needs attention</h2><div class="sub">Sorted by urgency</div></div></div><ul class="list">' +
      attn.map(function (a) {
        var col = { warn: 'var(--warn)', bad: 'var(--bad)', ai: 'var(--ai)', good: 'var(--good)' }[a.tone];
        return '<li><span style="color:' + col + '">' + icon(a.icon) + '</span><div class="grow"><a class="title" href="' + a.go + '" style="color:var(--text)">' + esc(a.title) + '</a><div class="meta ellipsis">' + esc(a.meta) + '</div></div>' + icon('chevronRight', 'i-s faint') + '</li>';
      }).join('') + '</ul></section>';

    var row2 = [];
    if (A.can('inbox')) {
      var aiHandled = conversations.filter(function (c) { return c && c.handler === 'ai'; }).length;
      var aiShare = conversations.length ? Math.round(aiHandled / conversations.length * 100) + '%' : 'None';
      var convSeries = arr(NX.convVolume);
      var convLabels = convSeries.map(function (_, i) {
        var d = new Date();
        d.setDate(d.getDate() - (convSeries.length - 1 - i));
        return String(d.getDate());
      });
      var convTipLabels = convSeries.map(function (_, i) {
        var d = new Date();
        d.setDate(d.getDate() - (convSeries.length - 1 - i));
        return d.getDate() + ' ' + months[d.getMonth()];
      });
      var convChart = convSeries.length
        ? UI.chart('ov-conv', { type: 'bar', height: 140, title: 'Conversations per day', labels: convLabels, tipLabels: convTipLabels, series: [{ name: 'Conversations', values: convSeries, color: 'var(--series-1)' }] })
        : UI.empty('No conversation data yet', 'Daily volume appears here once messages are recorded.');
      row2.push('<section class="card"><div class="card-head"><div><h2>Conversations</h2><div class="sub">Last 14 days, all channels</div></div><a class="btn sm" href="#/inbox">Open inbox</a></div><div class="card-body">' +
        '<div class="row" style="gap:24px;margin-bottom:12px"><div><div class="kpi-label">Unanswered</div><div class="kpi-value" style="font-size:22px">' + unanswered + '</div></div><div><div class="kpi-label">First response</div><div class="kpi-value" style="font-size:22px">' + firstResponse(conversations) + '</div></div><div><div class="kpi-label">Resolved by AI</div><div class="kpi-value" style="font-size:22px">' + aiShare + '</div></div></div>' + convChart +
        '</div></section>');
    }
    if (A.can('inventory')) {
      var low = lowStock.slice().sort(function (a, b) {
        var ta = Number(a.threshold) || 0, tb = Number(b.threshold) || 0;
        var xa = ta ? a.stock / ta : 0, xb = tb ? b.stock / tb : 0;
        return xa - xb;
      });
      row2.push('<section class="card"><div class="card-head"><div><h2>Low stock</h2><div class="sub">At or below threshold</div></div><a class="btn sm" href="#/inventory">View inventory</a></div><ul class="list">' +
        (low.length ? low.map(function (p) {
          var thr = Number(p.threshold) || 0;
          var pct = thr > 0 ? Math.min(100, p.stock / thr * 100) : (p.stock === 0 ? 100 : 0);
          return '<li><div class="grow"><div class="row between"><span class="title ellipsis">' + esc(p.name) + '</span><span class="num small ' + (p.stock === 0 ? 'down' : '') + '">' + p.stock + ' / ' + p.threshold + '</span></div><div class="meter ' + (p.stock === 0 ? 'bad' : 'warn') + ' mt-8"><i style="width:' + Math.max(2, pct) + '%"></i></div></div></li>';
        }).join('') : '<li>' + UI.empty('No low-stock products', 'Products at or below their alert level appear here.') + '</li>') + '</ul></section>');
    }
    if (A.can('employees') || (A.me && A.me.role === 'owner')) {
      var taskBars = arr(NX.departments).map(function (d) {
        var ts = arr(NX.tasks).filter(function (t) { return t && t.dept === d.id; });
        var done = ts.filter(function (t) { return t.status === 'Done'; }).length;
        return [d.name, ts.length ? Math.round(done / ts.length * 100) : 0];
      });
      row2.push('<section class="card"><div class="card-head"><div><h2>Task completion</h2><div class="sub">By department</div></div><a class="btn sm" href="#/tasks">View tasks</a></div><div class="card-body">' +
        (taskBars.length ? UI.hbars(taskBars, function (v) { return v + '%'; }) : UI.empty('No task data yet', 'Task completion by department appears here once tasks are recorded.')) + '</div></section>');
    }

    var row3 = [];
    if (A.can('agents')) {
      var agents = arr(NX.agents);
      row3.push('<section class="card"><div class="card-head"><div><h2>AI agent activity</h2><div class="sub">Recorded actions</div></div><a class="btn sm" href="#/agents">Manage agents</a></div><table class="t"><thead><tr><th>Agent</th><th class="num">Actions</th><th class="num">Escalated</th><th>Status</th></tr></thead><tbody>' +
        (agents.length ? agents.map(function (a) {
          return '<tr class="click" onclick="location.hash=\'#/agents/a/' + a.id + '\'"><td><div class="cell-2">' + UI.agentAvatar(a.short, 's') + esc(nm(a)) + '</div></td><td class="num">' + (a.runs || 0) + '</td><td class="num">' + (a.escal || 0) + '</td><td>' + (a.on ? '<span class="badge good">On</span>' : '<span class="badge">Off</span>') + '</td></tr>';
        }).join('') : '<tr><td colspan="4">' + UI.empty('No agents configured', 'Agent activity appears here once agents are set up.') + '</td></tr>') + '</tbody></table></section>');
    }
    var auditRows = arr(NX.audit).slice(0, 6);
    row3.push('<section class="card"><div class="card-head"><div><h2>Recent activity</h2><div class="sub">People, AI agents and workflows</div></div>' + (A.isAdmin() ? '<a class="btn sm" href="#/settings/audit">Audit log</a>' : '') + '</div><div class="card-body">' +
      (auditRows.length ? '<ul class="timeline">' + auditRows.map(function (e) {
        var act = String(e.action || '');
        var cls = e.type === 'AI agent' ? 'ai' : e.result === 'Failed' ? 'bad' : e.result === 'Success' ? 'good' : '';
        return '<li class="' + cls + '"><div><b style="font-weight:600">' + esc(e.actor || 'Unknown') + '</b> <span class="muted">' + esc(act.charAt(0).toLowerCase() + act.slice(1)) + '</span> ' + esc(e.res || '') + '</div><div class="when">' + esc(e.when || '') + (e.type && e.type !== 'Employee' ? ', ' + esc(e.type) : '') + '</div></li>';
      }).join('') + '</ul>' : UI.empty('No activity yet', 'Recorded actions appear here as your team works.')) + '</div></section>');

    return '<div class="page">' +
      '<div class="page-head"><div><h1>' + greet + (meName ? ', ' + esc(meName) : '') + '</h1><p>Here is how ' + esc((NX.business && NX.business.name) || 'your workspace') + ' is doing, ' + rangeLabel + '.</p></div>' +
      '<div class="actions"><div class="seg" role="group" aria-label="Date range">' +
        [['today', 'Today'], ['7d', '7 days'], ['30d', '30 days'], ['q', 'Quarter']].map(function (o) { return '<button data-act="range" data-v="' + o[0] + '" aria-pressed="' + (range === o[0]) + '">' + o[1] + '</button>'; }).join('') +
      '</div></div></div>' +
      kpis +
      '<div class="grid g-main mt-16">' + salesCard + attnCard + '</div>' +
      (row2.length ? '<div class="grid g-' + Math.min(3, row2.length) + ' mt-16">' + row2.join('') + '</div>' : '') +
      '<div class="grid g-' + Math.min(2, row3.length) + ' mt-16">' + row3.join('') + '</div>' +
      '</div>';

    function kpi(label, value, delta) {
      var text = String(value == null ? 'None' : value);
      var financial = text.indexOf('GH') === 0;
      var v = financial ? '<small>GH₵</small>' + text.replace(/^GH₵ /, '') : text;
      var tone = label === 'Outstanding invoices' ? (overdueAmt ? 'bad' : outstanding ? 'warn' : 'income') : label === 'Total expenses' ? 'expense' : 'income';
      return '<div class="kpi' + (financial ? ' balance-card ' + tone : '') + '"><div class="kpi-label">' + label + '</div><div class="kpi-value">' + v + '</div><div class="kpi-delta">' + delta + '</div>' + (financial ? '<span class="balance-chip" aria-hidden="true"></span><span class="balance-mark" aria-hidden="true">N</span>' : '') + '</div>';
    }
  };
  A.actions.range = function (el) { A.state.range = el.getAttribute('data-v'); A.render(); };

  /* ================= Inbox ================= */
  A.state.inboxTab = 'all';
  A.state.composer = 'reply';
  var tabs = [['all', 'All open'], ['mine', 'Mine'], ['unassigned', 'Unassigned'], ['ai', 'AI handling'], ['resolved', 'Resolved']];
  function convFilter(c) {
    var t = A.state.inboxTab, q = (A.state.inboxQ || '').toLowerCase();
    var cust = NX.customer(c.customer) || {};
    if (q && (nm(cust, '') + ' ' + (cust.company || '') + ' ' + (c.cat || '')).toLowerCase().indexOf(q) === -1) return false;
    if (A.state.inboxChan && c.channel !== A.state.inboxChan) return false;
    if (t === 'resolved') return c.status === 'Resolved';
    if (c.status === 'Resolved') return false;
    if (t === 'mine') return c.assignee === A.me.emp;
    if (t === 'unassigned') return !c.assignee;
    if (t === 'ai') return c.handler === 'ai';
    return true;
  }

  A.views.inbox = function (r) {
    var list = arr(NX.conversations).filter(convFilter);
    var cur = NX.byId(NX.conversations, r.sub) || null;
    var counts = {};
    tabs.forEach(function (t) { var s = A.state.inboxTab; A.state.inboxTab = t[0]; counts[t[0]] = arr(NX.conversations).filter(convFilter).length; A.state.inboxTab = s; });

    var listHtml = '<section class="inbox-list" aria-label="Conversations"><div class="inbox-list-head">' +
      '<div class="row between"><h1 style="font-size:18px">Inbox</h1><button class="btn sm" data-act="inbox-chan">' + icon('filter', 'i-s') + (A.state.inboxChan ? channelName(A.state.inboxChan) : 'All channels') + '</button></div>' +
      '<div class="input-icon">' + icon('search', 'i-s') + '<input class="input input-sm" placeholder="Search by name or topic" data-input="inbox-q" value="' + esc(A.state.inboxQ || '') + '" aria-label="Search conversations"></div>' +
      '<div class="tabs" role="tablist" style="margin:0 -16px -11px;padding:0 10px;border-bottom:0">' + tabs.map(function (t) { return '<button class="tab" role="tab" data-act="inbox-tab" data-v="' + t[0] + '" aria-selected="' + (A.state.inboxTab === t[0]) + '" style="padding:8px 6px;font-size:13px">' + t[1] + '<span class="count">' + counts[t[0]] + '</span></button>'; }).join('') + '</div>' +
      '</div><div class="convs">' +
      (list.length ? list.map(function (c) {
        var cust = NX.customer(c.customer) || {};
        var custName = nm(cust, 'Customer');
        var last = arr(c.messages).filter(function (m) { return m && (m.dir === 'in' || m.dir === 'out'); }).slice(-1)[0] || {};
        var asg = c.assignee ? NX.employee(c.assignee) : null;
        return '<a class="conv ' + (c.unread ? 'unread' : '') + '" href="#/inbox/' + c.id + '" data-act="open-conversation" data-id="' + c.id + '" aria-selected="' + (cur && cur.id === c.id) + '" style="color:inherit;text-decoration:none">' +
          UI.avatar(custName) + '<div class="c-body"><div class="c-top">' + (c.unread ? '<span class="unread-dot" aria-label="Unread"></span>' : '') + '<span class="c-name">' + esc(custName) + '</span><span class="c-time">' + esc(c.time || '') + '</span></div>' +
          '<div class="c-snip">' + (last.dir === 'out' ? (last.ai ? 'AI: ' : 'You: ') : '') + esc(String(last.text || '').split('\n')[0]) + '</div>' +
          '<div class="c-meta">' + UI.chan(c.channel) + UI.prio(c.prio) +
            (c.handler === 'ai' ? '<span class="badge ai">' + icon('sparkle', 'i-s') + 'AI</span>' : '<span class="badge accent">' + icon('user', 'i-s') + (asg ? esc(String(nm(asg)).split(' ')[0]) : 'Human') + '</span>') +
            (c.escalated || arr(c.messages).some(function (m) { return m && m.dir === 'event' && /escalated/i.test(m.text || ''); }) ? '<span class="badge warn">Escalated</span>' : '') +
          '</div></div></a>';
      }).join('') : UI.empty('Nothing here', 'No conversations match this view.')) +
      '</div></section>';

    var thread, ctx;
    if (!cur) {
      thread = '<section class="thread" style="align-items:center;justify-content:center">' + UI.empty('Select a conversation', 'Messages from WhatsApp, email, Telegram, website chat, Instagram and Messenger arrive here.') + '</section>';
      ctx = '<aside class="ctx"></aside>';
    } else {
      var cust = NX.customer(cur.customer) || {};
      var custName = nm(cust, 'Customer');
      var chName = channelName(cur.channel);
      var aiMode = cur.handler === 'ai';
      var head = '<div class="thread-head"><button class="icon-btn" data-act="inbox-back" aria-label="Back to list" style="display:none" id="inbox-back">' + icon('chevronLeft') + '</button>' + UI.avatar(custName) +
        '<div style="flex:1;min-width:0"><div style="font-weight:600">' + esc(custName) + (cust.company ? ' <span class="muted" style="font-weight:400">' + esc(cust.company) + '</span>' : '') + '</div><div class="row small muted" style="gap:10px">' + UI.chan(cur.channel, true) + '<span>' + esc(cur.cat || '') + '</span></div></div>' +
        '<div class="actions">' + UI.status(cur.status) +
        (cur.status !== 'Resolved' ? '<button class="btn sm" data-act="conv-resolve">' + icon('check', 'i-s') + 'Resolve</button>' : '<button class="btn sm" data-act="conv-reopen">Reopen</button>') +
        '<button class="icon-btn" data-act="toggle-ctx" aria-label="Show customer details">' + icon('panel') + '</button></div></div>';

      var handlingAgent = arr(NX.agents).filter(function (a) { return a && a.name === cur.agent; })[0] || {};
      var handler = aiMode
        ? '<div class="handler ai" role="status">' + UI.agentAvatar(handlingAgent.short || '?', 's') + '<div class="h-text"><b>' + esc(cur.agent || nm(handlingAgent, 'AI agent')) + '</b> is replying to this conversation. It uses live product, stock and order records and cannot approve refunds or confirm payments.</div><button class="btn primary sm" data-act="takeover">' + icon('hand', 'i-s') + 'Take over</button></div>'
        : '<div class="handler human" role="status">' + icon('user', 'i-s') + '<div class="h-text"><b>Human controlled.</b> AI will not send replies here. ' + (cur.assignee ? esc(nm(NX.employee(cur.assignee))) + ' is responsible.' : '') + '</div><button class="btn sm" data-act="handback">' + icon('sparkle', 'i-s') + 'Hand back to AI</button></div>';

      var msgs = '<div class="messages" id="msgs"><div class="day-sep">Today</div>' + arr(cur.messages).map(function (m) {
        if (m.dir === 'event') return '<div class="sys-event">' + icon(/escalat/i.test(m.text) ? 'flag' : /took over/i.test(m.text) ? 'hand' : 'sparkle', 'i-s') + esc(m.text) + '</div>';
        if (m.dir === 'trace') return '<div class="tool-trace" title="Backend tools the agent used to get authoritative data">' + icon('layers', 'i-s') + ' Looked up: <code>' + esc(m.text) + '</code></div>';
        if (m.dir === 'note') return '<div class="msg note"><div class="bubble">' + icon('note', 'i-s') + ' ' + esc(m.text) + '</div><div class="m-meta" style="justify-content:center">Internal note, not visible to customer, ' + m.at + '</div></div>';
        var who = m.dir === 'in' ? esc(String(custName).split(' ')[0]) : m.ai ? esc(m.by || cur.agent || 'AI agent') : String(m.by || '').indexOf('workflow:') === 0 ? 'Workflow' : m.by ? esc(String(nm(NX.employee(m.by))).split(' ')[0]) : 'You';
        var ms = String(m.status || '').toLowerCase();
        var st = !ms ? '' : ms === 'read' ? icon('checks', 'i-s') + 'Read'
          : ms === 'delivered' ? icon('checks', 'i-s') + 'Delivered'
          : ms === 'waiting for channel' ? icon('alert', 'i-s') + 'Waiting for the channel to be connected'
          : ms === 'failed' ? icon('alert', 'i-s') + 'Not delivered'
          : ms === 'retry scheduled' ? icon('clock', 'i-s') + 'Retrying'
          : ms === 'queued' ? icon('clock', 'i-s') + 'Queued'
          : icon('check', 'i-s') + 'Sent';
        return '<div class="msg ' + m.dir + (m.ai ? ' by-ai' : '') + '"><div class="bubble">' + esc(m.text) + (m.attach ? '\n<span class="tag mt-8">' + icon('paperclip', 'i-s') + '&nbsp;' + esc(m.attach) + '</span>' : '') + '</div><div class="m-meta">' + (m.ai ? icon('sparkle', 'i-s') : '') + who + ', ' + esc(clock(m.at)) + (st ? '<span class="row" style="gap:3px">' + st + '</span>' : '') + '</div></div>';
      }).join('') + '</div>';

      var draft = cur.draft && !aiMode ? '<div class="draft"><div class="draft-head">' + icon('sparkle', 'i-s') + 'Suggested reply from ' + esc(cur.agent || 'AI agent') + '<span class="faint" style="font-weight:400;margin-left:auto">Not sent. Review before sending.</span></div><div class="draft-body">' + esc(cur.draft) + '</div><div class="draft-foot"><button class="btn sm ghost" data-act="draft-discard">Discard</button><button class="btn sm" data-act="draft-edit">Edit</button><button class="btn sm primary" data-act="draft-send">Send as is</button></div></div>'
        : cur.draft && aiMode ? '<div class="draft"><div class="draft-head">' + icon('clock', 'i-s') + 'Waiting for a person<span class="faint" style="font-weight:400;margin-left:auto">The agent escalated this conversation</span></div><div class="draft-body">' + esc(cur.draft) + '</div><div class="draft-foot"><span class="small muted" style="margin-right:auto">Take over above to review, edit and send this reply.</span></div></div>' : '';

      var winNote = cur.channel === 'whatsapp' ? 'WhatsApp free-form replies are subject to its messaging window. After that, use an approved template.' : cur.channel === 'email' ? 'Replies are sent from ' + ((NX.business && NX.business.email) || 'your configured email') + '.' : 'Replying on ' + chName + '.';
      var mode = A.state.composer;
      var composer = '<div class="composer ' + (mode === 'note' ? 'note-mode' : '') + '">' +
        '<div class="composer-tabs"><button data-act="composer" data-v="reply" aria-pressed="' + (mode === 'reply') + '">Reply on ' + chName + '</button><button data-act="composer" data-v="note" aria-pressed="' + (mode === 'note') + '">Internal note</button></div>' +
        (aiMode && mode === 'reply'
          ? '<div class="callout ai">' + icon('sparkle') + '<div style="flex:1">' + esc(cur.agent) + ' is handling replies. Take over to write to the customer yourself, or switch to Internal note to brief your team.</div></div>'
          : '<textarea id="reply" aria-label="' + (mode === 'note' ? 'Internal note' : 'Reply') + '" placeholder="' + (mode === 'note' ? 'Write a note your team can see. Mention someone with @.' : 'Write a reply to ' + esc(String(custName).split(' ')[0])) + '"></textarea>' +
            '<div class="composer-bar"><button class="icon-btn" data-act="attach" aria-label="Attach file">' + icon('paperclip') + '</button>' +
            '<button class="btn ghost sm" data-act="draft-save">' + icon('note', 'i-s') + 'Save draft</button>' +
            (mode === 'reply' ? '<button class="btn sm ai" data-act="ai-draft">' + icon('sparkle', 'i-s') + 'Draft with AI</button><span class="small faint" style="margin-left:6px">' + esc(winNote) + '</span>' : '') +
            '<span style="flex:1"></span><button class="btn primary sm" data-act="send">' + icon('send', 'i-s') + (mode === 'note' ? 'Add note' : 'Send') + '</button></div>') +
        '</div>';

      thread = '<section class="thread" aria-label="Conversation">' + head + handler + msgs + draft + composer + '</section>';

      var orders = arr(NX.orders).filter(function (o) { return o && o.customer === cust.id; }).slice(0, 3);
      var empOpts = arr(NX.employees).filter(function (e) { return e && e.status === 'active' && ['sales', 'support', 'manager', 'finance', 'owner', 'admin'].indexOf(e.role) > -1; }).map(function (e) { return [e.id, nm(e)]; });
      ctx = '<aside class="ctx" aria-label="Customer details">' +
        '<div class="ctx-sec"><div class="row" style="gap:12px">' + UI.avatar(custName, 'l') + '<div style="min-width:0"><div style="font-weight:600">' + esc(custName) + '</div><div class="small muted">' + esc(cust.company || 'Individual customer') + '</div></div></div>' +
          '<dl class="kv mt-12"><dt>Phone</dt><dd>' + esc(cust.phone || '') + '</dd><dt>Email</dt><dd>' + esc(cust.email || '') + '</dd><dt>City</dt><dd>' + esc(cust.city || '') + '</dd><dt>Lifetime</dt><dd class="num">' + money(cust.value || 0, { dp: 0 }) + ', ' + (cust.orders || 0) + ' orders</dd></dl>' +
          '<div class="row wrap mt-12" style="gap:6px">' + arr(cust.tags).map(function (t) { return '<span class="tag">' + esc(t) + '</span>'; }).join('') + '</div>' +
          (cust.id ? '<a class="btn sm mt-12" href="#/customers/c/' + cust.id + '">Open customer</a></div>' : '</div>') +
        '<div class="ctx-sec"><h3>Handling</h3><div class="stack" style="gap:10px">' +
          '<div class="field"><label for="asg">Assigned to</label><select id="asg" class="input input-sm" data-change="conv-assign"><option value="">Unassigned</option>' + empOpts.map(function (o) { return '<option value="' + o[0] + '"' + (cur.assignee === o[0] ? ' selected' : '') + '>' + esc(o[1]) + '</option>'; }).join('') + '</select></div>' +
          '<div class="field"><label for="pri">Priority</label><select id="pri" class="input input-sm" data-change="conv-prio">' + ['Low', 'Normal', 'High', 'Urgent'].map(function (p, i) { return '<option value="' + (i + 1) + '"' + (cur.prio === i + 1 ? ' selected' : '') + '>' + p + '</option>'; }).join('') + '</select></div>' +
          '<div class="field"><label for="cat">Category</label><select id="cat" class="input input-sm" data-change="conv-cat">' + ['Order enquiry', 'Product question', 'Delivery', 'Payment', 'Invoice', 'Complaint', 'Other'].map(function (p) { return '<option' + (cur.cat === p ? ' selected' : '') + '>' + p + '</option>'; }).join('') + '</select></div>' +
        '</div></div>' +
        '<div class="ctx-sec"><div class="row between" style="margin-bottom:10px"><h3 style="margin:0">Recent orders</h3>' + (A.can('orders') ? '<button class="btn ghost sm" data-act="new-order" data-customer="' + cust.id + '">' + icon('plus', 'i-s') + 'New</button>' : '') + '</div>' +
          (orders.length ? '<div class="stack" style="gap:8px">' + orders.map(function (o) { return '<a href="#/orders/o/' + o.id + '" class="row between small" style="color:var(--text)"><span><b style="font-weight:600">' + o.id + '</b><br><span class="faint">' + esc(o.date) + '</span></span><span style="text-align:right"><span class="num">' + money(NX.orderTotal(o), { dp: 0 }) + '</span><br>' + UI.status(o.status) + '</span></a>'; }).join('') + '</div>' : '<p class="small muted">No orders yet.</p>') +
        '</div>' +
        '<div class="ctx-sec"><h3>Channel</h3><div class="row small" style="gap:8px"><i class="dot"></i>' + chName + '</div><p class="small faint mt-8">Delivery and read receipts shown where the channel provides them.</p></div>' +
        '</aside>';
    }
    return '<div class="page fill"><div class="inbox ' + (cur ? 'open' : '') + (A.state.showCtx ? ' show-ctx' : '') + '" id="inbox">' + listHtml + thread + ctx + '</div></div>';
  };
  var readRequested = {};
  window.addEventListener('nexora:data', function () { readRequested = {}; });
  function markConversationRead(id) {
    var conv = NX.byId(NX.conversations, id);
    if (!conv || !conv.unread || readRequested[id]) return null;
    readRequested[id] = true;
    return NXActions.run(function () { return NXApi.mutate('PATCH', '/conversations/' + id, { unread: false }); }, null, 'Could not mark the conversation as read');
  }
  A.mounts.inbox = function (c) {
    var m = c.querySelector('#msgs');
    if (m) m.scrollTop = m.scrollHeight;
    var b = c.querySelector('#inbox-back');
    if (b && window.innerWidth <= 900) b.style.display = '';
    if (A.route().sub) void markConversationRead(A.route().sub);
    A.renderNav();
  };
  A.actions['open-conversation'] = function (el) {
    var id = el.getAttribute('data-id');
    if (A.route().sub !== id) location.hash = '#/inbox/' + id;
    return markConversationRead(id);
  };
  function curConv() { return NX.byId(NX.conversations, A.route().sub); }
  A.actions['inbox-tab'] = function (el) { A.state.inboxTab = el.getAttribute('data-v'); A.render(); };
  A.actions['inbox-q'] = function (el) {
    A.state.inboxQ = el.value; var pos = el.selectionStart; A.render();
    var n = document.querySelector('[data-input="inbox-q"]'); n.focus(); n.setSelectionRange(pos, pos);
  };
  A.actions['inbox-chan'] = function (el) {
    var items = [{ label: 'All channels', checked: !A.state.inboxChan, fn: function () { A.state.inboxChan = ''; A.render(); } }, 'sep'];
    Object.keys(NX.channels || {}).forEach(function (k) { items.push({ label: channelName(k), checked: A.state.inboxChan === k, fn: function () { A.state.inboxChan = k; A.render(); } }); });
    UI.menu(el, items);
  };
  A.actions['inbox-back'] = function () { location.hash = '#/inbox'; };
  A.actions['toggle-ctx'] = function () { A.state.showCtx = !A.state.showCtx; document.getElementById('inbox').classList.toggle('show-ctx', A.state.showCtx); };
  A.actions.composer = function (el) { A.state.composer = el.getAttribute('data-v'); A.render(); var t = document.getElementById('reply'); if (t) t.focus(); };
  A.actions.takeover = function () {
    var c = curConv(); if (!c) return;
    A.state.composer = 'reply';
    return NXActions.run(function () { return NXApi.mutate('POST', '/conversations/' + c.id + '/takeover', {}); }, 'You are now handling this conversation. AI replies are paused.');
  };
  A.actions.handback = function () {
    var c = curConv(); if (!c) return;
    return NXActions.run(async function () {
      await NXApi.mutate('PATCH', '/conversations/' + c.id, { mode: 'ai' });
      await NXApi.mutate('POST', '/conversations/' + c.id + '/assign', { employeeId: null, teamId: null });
    }, 'Handed back to AI');
  };
  A.actions.send = function () {
    var c = curConv(), t = document.getElementById('reply');
    if (!c || !t) return;
    var text = t.value.trim(), note = A.state.composer === 'note';
    if (!text) { t.focus(); t.style.borderColor = 'var(--bad)'; t.placeholder = 'Write something before sending.'; return; }
    return NXActions.run(function () {
      return NXApi.mutate('POST', '/conversations/' + c.id + (note ? '/notes' : '/reply'), { text: text });
    }, note ? 'Note added' : 'Message sent on ' + channelName(c.channel));
  };
  A.actions['ai-draft'] = function () {
    var c = curConv();
    var t = document.getElementById('reply');
    if (!c || !t) return;
    t.value = c.draft || 'Thank you for your message. Let me check this for you and come back to you shortly.';
    t.focus();
    UI.toast('Draft added. Review before sending.');
  };
  A.actions['draft-save'] = function () {
    var c = curConv(), t = document.getElementById('reply');
    if (!c || !t || !t.value.trim()) { UI.toast('Write something before saving a draft'); return; }
    return NXActions.run(function () { return NXApi.mutate('POST', '/conversations/' + c.id + '/drafts', { text: t.value.trim() }); }, 'Draft saved');
  };
  A.actions['draft-send'] = function () {
    var c = curConv(); if (!c || !c.draft) return;
    var text = c.draft;
    return NXActions.run(async function () {
      await NXApi.mutate('POST', '/conversations/' + c.id + '/reply', { text: text });
      await NXApi.mutate('POST', '/conversations/' + c.id + '/drafts', { text: null });
    }, 'Message sent on ' + channelName(c.channel));
  };
  A.actions['draft-edit'] = function () {
    var c = curConv(), t = document.getElementById('reply');
    if (!c || !t || !c.draft) return;
    A.state.composer = 'reply'; t.value = c.draft; t.focus();
  };
  A.actions['draft-discard'] = function () {
    var c = curConv(); if (!c) return;
    return NXActions.run(function () { return NXApi.mutate('POST', '/conversations/' + c.id + '/drafts', { text: null }); }, 'Suggestion discarded');
  };
  A.actions['conv-resolve'] = function () {
    var c = curConv(); if (!c) return;
    return NXActions.run(function () { return NXApi.mutate('PATCH', '/conversations/' + c.id, { status: 'Resolved' }); }, 'Conversation resolved');
  };
  A.actions['conv-reopen'] = function () {
    var c = curConv(); if (!c) return;
    return NXActions.run(function () { return NXApi.mutate('PATCH', '/conversations/' + c.id, { status: 'Open' }); }, 'Conversation reopened');
  };
  A.actions['conv-assign'] = function (el) {
    var c = curConv(); if (!c) return;
    var id = el.value || null;
    return NXActions.run(function () { return NXApi.mutate('POST', '/conversations/' + c.id + '/assign', { employeeId: id }); }, id ? 'Assigned to ' + nm(NX.employee(id)) : 'Conversation unassigned');
  };
  A.actions['conv-prio'] = function (el) {
    var c = curConv(); if (!c) return;
    var prio = Number(el.value);
    return NXActions.run(function () { return NXApi.mutate('PATCH', '/conversations/' + c.id, { priority: prio }); }, 'Priority updated');
  };
  A.actions['conv-cat'] = function (el) {
    var c = curConv(); if (!c) return;
    var cat = el.value;
    return NXActions.run(function () { return NXApi.mutate('PATCH', '/conversations/' + c.id, { category: cat }); }, 'Category updated');
  };
  A.actions.attach = function () {
    var c = curConv(); if (!c) return;
    var input = document.createElement('input');
    input.type = 'file'; input.style.display = 'none';
    document.body.appendChild(input);
    input.addEventListener('change', function () {
      var file = input.files && input.files[0];
      if (file) {
        void NXActions.run(async function () {
          await NXActions.uploadFile(file, { conversationId: c.id });
          await NXApi.mutate('POST', '/conversations/' + c.id + '/notes', { text: 'Attached file: ' + file.name });
        }, 'File attached and noted');
      }
      input.remove();
    });
    input.click();
  };

  /* ================= Customers ================= */
  A.state.custSort = { k: 'value', d: -1 };
  A.views.customers = function (r) {
    var q = (A.state.custQ || '').toLowerCase(), tag = A.state.custTag || '';
    var rows = arr(NX.customers).filter(function (c) {
      return c && (!q || (nm(c, '') + ' ' + (c.company || '') + ' ' + (c.phone || '') + ' ' + (c.email || '') + ' ' + (c.city || '')).toLowerCase().indexOf(q) > -1) && (!tag || arr(c.tags).indexOf(tag) > -1);
    });
    var s = A.state.custSort;
    rows.sort(function (a, b) { var x = a[s.k], y = b[s.k]; return (typeof x === 'string' ? String(x).localeCompare(String(y)) : (Number(x) || 0) - (Number(y) || 0)) * s.d; });
    var tags = [];
    arr(NX.customers).forEach(function (c) { if (c) arr(c.tags).forEach(function (t) { if (tags.indexOf(t) === -1) tags.push(t); }); });
    var dups = arr(NX.customers).filter(function (c) { return c && c.duplicateOf; });
    var th = function (k, l, cls) { return '<th class="sortable ' + (cls || '') + '" data-act="cust-sort" data-k="' + k + '" aria-sort="' + (s.k === k ? (s.d > 0 ? 'ascending' : 'descending') : 'none') + '">' + l + (s.k === k ? ' ' + icon(s.d > 0 ? 'arrowUp' : 'arrowDown', 'i-s') : '') + '</th>'; };
    return '<div class="page"><div class="page-head"><div><h1>Customers</h1><p>' + NX.customers.length + ' customers. Linked to their conversations, orders and invoices.</p></div><div class="actions"><button class="btn" data-act="export">' + icon('download', 'i-s') + 'Export</button><button class="btn primary" data-act="new-customer">' + icon('plus', 'i-s') + 'New customer</button></div></div>' +
      (dups.length ? '<div class="callout warn" style="margin-bottom:16px">' + icon('merge') + '<div style="flex:1"><b>Possible duplicate.</b> ' + esc(nm(dups[0])) + ' may duplicate ' + esc(nm(NX.customer(dups[0].duplicateOf))) + '.</div><button class="btn sm" data-act="review-dup" data-id="' + dups[0].id + '">Review</button></div>' : '') +
      '<div class="card"><div class="toolbar"><div class="input-icon" style="width:300px;max-width:100%">' + icon('search', 'i-s') + '<input class="input input-sm" placeholder="Search name, company, phone or email" data-input="cust-q" value="' + esc(A.state.custQ || '') + '" aria-label="Search customers"></div>' +
        '<select class="input input-sm" style="width:auto" data-change="cust-tag" aria-label="Filter by tag"><option value="">All tags</option>' + tags.map(function (t) { return '<option' + (t === tag ? ' selected' : '') + '>' + esc(t) + '</option>'; }).join('') + '</select>' +
        '<span class="small faint" style="margin-left:auto">' + rows.length + ' shown</span></div>' +
      '<div class="table-wrap"><table class="t"><thead><tr>' + th('name', 'Customer') + '<th>Contact</th>' + th('city', 'City') + '<th>Tags</th>' + th('orders', 'Orders', 'num') + th('value', 'Lifetime value', 'num') + '<th>Owner</th><th>Last activity</th></tr></thead><tbody>' +
      (rows.length ? rows.map(function (c) {
        var o = NX.employee(c.owner);
        var oName = nm(o, 'Unassigned');
        return '<tr class="click" data-act="open-customer" data-id="' + c.id + '" tabindex="0"><td><div class="cell-2">' + UI.avatar(nm(c)) + '<div><div class="strong">' + esc(nm(c)) + (c.duplicateOf ? ' <span class="badge warn" style="margin-left:4px">Possible duplicate</span>' : '') + '</div><div class="l2">' + esc(c.company || 'Individual') + '</div></div></div></td>' +
          '<td><div class="small">' + esc(c.phone || '') + '</div><div class="small faint">' + esc(c.email || '') + '</div></td><td>' + esc(c.city || '') + '</td><td><div class="row wrap" style="gap:4px">' + arr(c.tags).map(function (t) { return '<span class="tag">' + esc(t) + '</span>'; }).join('') + '</div></td>' +
          '<td class="num">' + (c.orders || 0) + '</td><td class="num">' + money(c.value || 0) + '</td><td><div class="cell-2">' + UI.avatar(oName, 's') + '<span class="small">' + esc(String(oName).split(' ')[0]) + '</span></div></td><td class="small muted">' + esc(c.last || '') + '</td></tr>';
      }).join('') : '<tr><td colspan="8">' + UI.empty('No customers match', 'Try a different name or clear the tag filter.') + '</td></tr>') +
      '</tbody></table></div><div class="pager"><span>Showing 1 to ' + rows.length + ' of ' + rows.length + '</span><div class="row"><button class="btn sm" disabled>Previous</button><button class="btn sm" disabled>Next</button></div></div></div></div>';
  };
  A.mounts.customers = function (c, r) { if (r.sub === 'c' && r.id) openCustomer(r.id); };
  A.actions['cust-sort'] = function (el) { var k = el.getAttribute('data-k'), s = A.state.custSort; if (s.k === k) s.d *= -1; else { s.k = k; s.d = k === 'name' || k === 'city' ? 1 : -1; } A.render(); };
  A.actions['cust-q'] = function (el) { A.state.custQ = el.value; var p = el.selectionStart; A.render(); var n = document.querySelector('[data-input="cust-q"]'); n.focus(); n.setSelectionRange(p, p); };
  A.actions['cust-tag'] = function (el) { A.state.custTag = el.value; A.render(); };
  A.actions['open-customer'] = function (el) { openCustomer(el.getAttribute('data-id')); };
  A.actions.export = function () {
    var r = A.route(), path = '/analytics/export/customers', file = 'nexora-customers.csv', label = 'customers';
    if (r.page === 'orders') {
      path = '/analytics/export/orders'; file = 'nexora-orders.csv'; label = 'orders';
    } else if (r.page === 'analytics') {
      var dataset = r.sub === 'communication' ? 'conversations' : r.sub === 'people' ? 'employees' : 'sales';
      path = '/analytics/export/' + dataset; file = 'nexora-' + dataset + '.csv'; label = dataset;
    } else if (r.page === 'settings' && r.sub === 'audit') {
      path = '/audit-logs/export'; file = 'nexora-audit-logs.json'; label = 'audit logs';
    } else if (r.page === 'settings' && r.sub === 'data') {
      path = '/data/export'; file = 'nexora-workspace-data.json'; label = 'workspace data';
    }
    return NXActions.download(path, file, 'Could not export ' + label);
  };
  A.actions['review-dup'] = function (el) {
    var d = NX.customer(el.getAttribute('data-id'));
    var o = d && NX.customer(d.duplicateOf);
    if (!d || !o) return;
    var row = function (l, a, b) { return '<tr><td class="muted">' + l + '</td><td>' + esc(a) + '</td><td>' + esc(b) + '</td></tr>'; };
    UI.modal({ title: 'Review possible duplicate', wide: true, ok: 'Merge into ' + o.name,
      body: '<p class="muted" style="margin-bottom:12px">Merging moves conversations, orders and notes to the record you keep. The other record is archived, and the merge is recorded in the audit log.</p><div class="table-wrap card"><table class="t"><thead><tr><th></th><th>Keep: ' + esc(o.name) + '</th><th>Merge: ' + esc(d.name) + '</th></tr></thead><tbody>' +
        row('Company', o.company, d.company) + row('Phone', o.phone, d.phone) + row('Email', o.email, d.email) + row('Orders', o.orders, d.orders) + row('Since', o.since, d.since) + '</tbody></table></div>',
      onOk: function () { return NXActions.run(function () { return NXApi.mutate('POST', '/customers/' + o.id + '/merge', { sourceId: d.id }); }, 'Customers merged'); }
    });
  };
  function customerNoteDate(note) {
    var raw = note.createdAt || note.at || '';
    if (!raw) return '';
    var d = new Date(raw);
    if (isNaN(d.getTime())) return String(raw);
    return d.toLocaleDateString() + ', ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function customerNotesHtml(id) {
    var notes = (NX.customerNotes || []).filter(function (n) { return n.customerId === id; })
      .sort(function (a, b) { return String(b.createdAt || '').localeCompare(String(a.createdAt || '')); });
    if (!notes.length) return '<p class="small muted">No internal notes yet.</p>';
    return notes.map(function (n) {
      return '<div class="callout mt-8"><div>' + esc(n.text) + ' <span class="faint">' + esc(n.authorName || n.authorId || 'Team') + ', ' + esc(customerNoteDate(n)) + '</span></div></div>';
    }).join('');
  }

  function updateCustomerNotes(id, root) {
    var holder = root && root.querySelector('#customer-notes');
    if (holder) holder.innerHTML = customerNotesHtml(id);
  }

  async function loadCustomerNotes(id, root) {
    try {
      var notes = await NXApi.request('GET', '/customers/' + id + '/notes');
      var keep = (NX.customerNotes || []).filter(function (n) { return n.customerId !== id; });
      Object.assign(NX, { customerNotes: keep.concat(Array.isArray(notes) ? notes : []) });
      updateCustomerNotes(id, root);
    } catch (e) {
      /* Keep the bootstrap copy when a refresh is unavailable. */
    }
  }

  function openCustomer(id) {
    var c = NX.customer(id); if (!c) return;
    var orders = arr(NX.orders).filter(function (o) { return o && o.customer === id; });
    var convs = arr(NX.conversations).filter(function (v) { return v && v.customer === id; });
    var inv = arr(NX.invoices).filter(function (v) { return v && v.customer === id; });
    var bal = inv.reduce(function (a, v) { return a + v.total - v.paid; }, 0);
    var hasOverdue = inv.some(function (v) { return v.status === 'Overdue' && Number(v.total) > Number(v.paid); });
    UI.drawer({ title: c.name,
      head: '<div class="row" style="gap:12px">' + UI.avatar(c.name, 'l') + '<div><h2>' + esc(c.name) + '</h2><div class="small muted">' + esc(c.company || 'Individual customer') + ', ' + esc(c.city) + '</div></div></div>',
      body: '<div class="grid g-3" style="gap:10px;margin-bottom:18px">' +
          '<div class="balance-card income"><div class="kpi-label">Lifetime value</div><div class="kpi-value">' + money(c.value, { dp: 0 }) + '</div><div class="kpi-delta">Total customer spend</div><span class="balance-chip" aria-hidden="true"></span><span class="balance-mark" aria-hidden="true">N</span></div>' +
          '<div class="card card-body" style="padding:12px"><div class="kpi-label">Orders</div><div class="num" style="font-weight:600;font-size:16px">' + c.orders + '</div></div>' +
          '<div class="balance-card ' + (hasOverdue ? 'bad' : bal ? 'warn' : 'income') + '"><div class="kpi-label">Balance due</div><div class="kpi-value">' + money(bal, { dp: 0 }) + '</div><div class="kpi-delta">' + (hasOverdue ? 'Includes past-due invoices' : bal ? 'Outstanding across invoices' : 'All invoices settled') + '</div><span class="balance-chip" aria-hidden="true"></span><span class="balance-mark" aria-hidden="true">' + (hasOverdue ? '!' : 'N') + '</span></div></div>' +
        '<h3 style="margin-bottom:8px">Contact</h3><dl class="kv"><dt>Phone</dt><dd>' + esc(c.phone || '') + '</dd><dt>Email</dt><dd>' + esc(c.email || '') + '</dd><dt>Customer since</dt><dd>' + esc(c.since || '') + '</dd><dt>Account owner</dt><dd>' + esc(nm(NX.employee(c.owner), 'Unassigned')) + '</dd><dt>Identifiers</dt><dd>WhatsApp ' + esc(c.phone || '') + '<br>Email ' + esc(c.email || '') + '</dd></dl>' +
        '<h3 style="margin:18px 0 8px">Tags</h3><div class="row wrap" style="gap:6px">' + arr(c.tags).map(function (t) { return '<span class="tag">' + esc(t) + '</span>'; }).join('') + '<button class="btn ghost sm" data-act="add-tag" data-id="' + c.id + '">' + icon('plus', 'i-s') + 'Add tag</button></div>' +
        '<h3 style="margin:18px 0 8px">Conversations</h3>' + (convs.length ? convs.map(function (v) { return '<a class="row between" style="padding:8px 0;border-bottom:1px solid var(--border);color:var(--text)" href="#/inbox/' + v.id + '"><span class="row">' + UI.chan(v.channel) + esc(v.cat) + '</span>' + UI.status(v.status) + '</a>'; }).join('') : '<p class="small muted">No conversations yet.</p>') +
        '<h3 style="margin:18px 0 8px">Orders</h3>' + (orders.length ? orders.map(function (o) { return '<a class="row between" style="padding:8px 0;border-bottom:1px solid var(--border);color:var(--text)" href="#/orders/o/' + o.id + '"><span><b style="font-weight:600">' + o.id + '</b> <span class="faint small">' + esc(o.date) + '</span></span><span class="row"><span class="num">' + money(NX.orderTotal(o), { dp: 0 }) + '</span>' + UI.status(o.status) + '</span></a>'; }).join('') : '<p class="small muted">No orders yet.</p>') +
        '<h3 style="margin:18px 0 8px">Internal notes</h3><div id="customer-notes">' + customerNotesHtml(id) + '</div>' +
        '<textarea id="customer-note-text" class="input mt-8" placeholder="Add a note for your team" aria-label="New internal note"></textarea>' +
        '<button class="btn sm mt-8" data-act="customer-note-add" data-id="' + c.id + '">' + icon('plus', 'i-s') + 'Add note</button>',
      foot: '<button class="btn" data-act="edit-customer" data-id="' + c.id + '">' + icon('edit', 'i-s') + 'Edit</button>' + (A.can('orders') ? '<button class="btn primary" data-act="new-order" data-customer="' + c.id + '">' + icon('plus', 'i-s') + 'New order</button>' : ''),
      onMount: function (drawer) { void loadCustomerNotes(id, drawer); }
    });
  }
  A.actions['customer-note-add'] = function (el) {
    var id = el.getAttribute('data-id');
    var drawer = el.closest('.drawer');
    var input = drawer && drawer.querySelector('#customer-note-text');
    var text = input ? input.value.trim() : '';
    if (!text) { UI.toast('Enter a note first'); return; }
    return NXActions.run(function () { return NXApi.mutate('POST', '/customers/' + id + '/notes', { text: text }); }, 'Internal note added').then(function (note) {
      if (!note || !note.id) return note;
      var keep = (NX.customerNotes || []).filter(function (n) { return n.customerId !== id; });
      Object.assign(NX, { customerNotes: keep.concat([note]) });
      updateCustomerNotes(id, drawer);
      if (input) input.value = '';
      return note;
    });
  };
  A.actions['add-tag'] = function (el) {
    var c = NX.customer(el.getAttribute('data-id')); if (!c) return;
    UI.modal({ title: 'Add tag', body: UI.field({ label: 'Tag', required: true, placeholder: 'For example VIP', name: 'tag' }), ok: 'Add tag',
      onOk: function (m) {
        if (!UI.validate(m)) return false;
        var tag = m.querySelector('[name=tag]').value.trim();
        return NXActions.run(function () { return NXApi.mutate('PATCH', '/customers/' + c.id, { tags: (c.tags || []).concat([tag]) }); }, 'Tag added');
      } });
  };
  function customerForm(c) {
    c = c || {};
    return '<div class="form-grid">' + UI.field({ label: 'Full name', required: true, value: c.name, name: 'name' }) + UI.field({ label: 'Company', value: c.company, name: 'company' }) +
      UI.field({ label: 'Phone', type: 'tel', required: true, value: c.phone, placeholder: '+233 24 000 0000', name: 'phone', hint: 'Used to match WhatsApp messages.' }) + UI.field({ label: 'Email', type: 'email', value: c.email, name: 'email', err: 'Enter a valid email address.' }) +
      UI.field({ label: 'City', value: c.city, name: 'city' }) + UI.field({ label: 'Account owner', type: 'select', options: arr(NX.employees).filter(function (e) { return e && (e.role === 'sales' || e.role === 'manager'); }).map(function (e) { return [e.id, nm(e)]; }), value: c.owner || (A.me && A.me.emp), name: 'owner', required: true }) + '</div>';
  }
  function readForm(m) { var o = {}; m.querySelectorAll('[name]').forEach(function (i) { o[i.name] = i.value.trim(); }); return o; }
  A.readForm = readForm;
  A.actions['new-customer'] = function () {
    UI.modal({ title: 'New customer', body: customerForm(), ok: 'Create customer',
      onOk: function (m) {
        if (!UI.validate(m)) return false;
        var f = readForm(m);
        var dup = arr(NX.customers).filter(function (c) { return c && String(c.phone || '').replace(/\s/g, '') === f.phone.replace(/\s/g, ''); })[0];
        var body = { name: f.name, company: f.company, phone: f.phone, email: f.email, city: f.city || '', tags: ['New'], value: 0, orders: 0, since: new Date().toLocaleDateString('en', { month: 'short', year: 'numeric' }), owner: f.owner, last: 'Just now' };
        if (dup) body.duplicateOf = dup.id;
        return NXActions.run(function () { return NXApi.mutate('POST', '/customers', body); }, dup ? 'Customer created. It may duplicate ' + dup.name + '.' : 'Customer created').then(function (result) {
          if (result) A.go('#/customers');
          return result;
        });
      } });
  };
  A.actions['edit-customer'] = function (el) {
    var c = NX.customer(el.getAttribute('data-id')); if (!c) return;
    UI.modal({ title: 'Edit customer', body: customerForm(c), ok: 'Save changes',
      onOk: function (m) {
        if (!UI.validate(m)) return false;
        var f = readForm(m);
        return NXActions.run(function () { return NXApi.mutate('PATCH', '/customers/' + c.id, f); }, 'Customer updated');
      } });
  };
})();
