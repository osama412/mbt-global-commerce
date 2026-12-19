// MBT owner dashboard. Plain JS, no dependencies. Every value is escaped before it reaches the DOM.
(() => {
  const $ = (s) => document.querySelector(s);
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const usd = (cents) => cents == null ? "–" : new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100);
  const pct = (bps) => bps == null ? "–" : `${(bps / 100).toFixed(1)}%`;
  const label = (s) => esc(String(s).replace(/_/g, " "));
  const status = (s) => `<span class="status status--${esc(s)}">${label(s)}</span>`;
  const num = (n) => new Intl.NumberFormat("en-US").format(n ?? 0);
  // AI costs arrive in micro-dollars; show cents precision, or more for tiny amounts.
  const microUsd = (m) => m == null ? "–" : (m > 0 && m < 10_000 ? `$${(m / 1_000_000).toFixed(4)}` : new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(m / 1_000_000));
  // A tappable otpauth:// link opens the authenticator app directly on iPhone; the key is the fallback.
  const otpLink = (uri) => uri ? `<p><a class="mbt-btn mbt-btn--outline btn-sm" href="${esc(uri)}">Open in authenticator app</a></p>` : "";
  let me = null;
  let reauthPending = null;
  const when = (t) => t ? esc(new Date(t).toLocaleString()) : "–";

  // A code field switches between the 6-digit authenticator code and a 16-character recovery code.
  function setRecoveryMode(input, on) {
    if (!input) return;
    input.dataset.recovery = on ? "1" : "";
    input.value = "";
    if (on) {
      input.setAttribute("inputmode", "text"); input.removeAttribute("pattern"); input.maxLength = 24;
      input.setAttribute("autocapitalize", "characters"); input.setAttribute("autocomplete", "off"); input.setAttribute("spellcheck", "false");
      input.placeholder = "XXXX-XXXX-XXXX-XXXX";
    } else {
      input.setAttribute("inputmode", "numeric"); input.setAttribute("pattern", "[0-9]{6}"); input.maxLength = 6;
      input.setAttribute("autocomplete", "one-time-code"); input.removeAttribute("autocapitalize"); input.placeholder = "";
    }
    const toggle = document.querySelector(`[data-recovery-toggle="${input.id}"]`);
    const lbl = toggle?.dataset.label ? document.getElementById(toggle.dataset.label) : null;
    if (lbl) lbl.textContent = on ? "Recovery code" : "Authenticator code";
    if (toggle) toggle.textContent = on ? "Use the 6-digit code instead" : (toggle.dataset.offText ??= toggle.textContent);
  }
  document.addEventListener("click", (e) => {
    const t = e.target.closest("[data-recovery-toggle]");
    if (!t) return;
    e.preventDefault();
    const input = document.getElementById(t.dataset.recoveryToggle);
    t.dataset.offText ??= t.textContent;
    setRecoveryMode(input, !input.dataset.recovery);
    input.focus();
  });

  // Sessions use an HttpOnly cookie set by the server; this script never sees or stores a credential.
  async function api(path, opts = {}, retried = false) {
    const method = opts.method ?? "GET";
    const res = await fetch(path, {
      method, credentials: "same-origin",
      headers: method === "GET" ? {} : { "Content-Type": "application/json" },
      ...(method === "GET" ? {} : { body: opts.body ?? "{}" }),
    });
    const body = await res.json().catch(() => ({}));
    if (res.status === 401 && body.error === "reauth_required" && !retried) { await reauthenticate(); return api(path, opts, true); }
    if (res.status === 401 && body.error === "unauthorized") { showLogin(); throw Object.assign(new Error("Please sign in again."), { status: 401 }); }
    if (res.status === 403 && body.error === "mfa_enrollment_required") { showMfaEnrolment(); throw Object.assign(new Error("Set up two-step verification first."), { status: 403 }); }
    if (res.status === 429) throw Object.assign(new Error(`Too many requests. Try again in ${body.retryAfterSeconds ?? 60} seconds.`), { status: 429 });
    if (!res.ok) throw Object.assign(new Error(body.message || body.issues?.[0]?.message || body.error || `HTTP ${res.status}`), { status: res.status, body });
    return body;
  }

  /** Step-up: ask for the password (and code) again, then let the caller retry. */
  function reauthenticate() {
    if (reauthPending) return reauthPending;
    const dlg = $("#reauth");
    $("#reauthTotpRow").hidden = !me?.mfaEnabled;
    $("#reauthError").hidden = true;
    $("#reauthPassword").value = ""; setRecoveryMode($("#reauthTotp"), false);
    reauthPending = new Promise((resolve, reject) => {
      const cleanup = () => {
        $("#reauthForm").removeEventListener("submit", onSubmit);
        $("#reauthCancel").removeEventListener("click", onCancel);
        dlg.removeEventListener("cancel", onCancel);
        reauthPending = null;
      };
      const onSubmit = async (e) => {
        e.preventDefault();
        try {
          const totp = $("#reauthTotp").value.trim();
          await api("/api/auth/reauth", { method: "POST", body: JSON.stringify({ password: $("#reauthPassword").value, ...(me?.mfaEnabled && totp ? { totp } : {}) }) }, true);
          cleanup(); dlg.close(); resolve();
        } catch (err) { $("#reauthError").textContent = err.message; $("#reauthError").hidden = false; }
      };
      const onCancel = (e) => { e?.preventDefault?.(); cleanup(); dlg.close(); reject(new Error("Not confirmed. Nothing was changed.")); };
      $("#reauthForm").addEventListener("submit", onSubmit);
      $("#reauthCancel").addEventListener("click", onCancel);
      dlg.addEventListener("cancel", onCancel);
      dlg.showModal();
      $("#reauthPassword").focus();
    });
    return reauthPending;
  }
  const forbidden = (what) => `<p class="empty">Your role (${esc(me.role)}) does not have access to ${esc(what)}.</p>`;

  // ---- charts: single-series horizontal bars with hover tooltip and a table alongside
  function bars(rows) {
    const max = Math.max(1, ...rows.map((r) => Math.abs(r.value)));
    return `<div class="bars" role="img" aria-label="Bar chart; see table for values">${rows.map((r) => `
      <div class="bar"><span>${esc(r.label)}</span><div class="bar__track"><div class="bar__fill" data-w="${((Math.abs(r.value) / max) * 100).toFixed(2)}" data-tip="${esc(`${r.label}: ${usd(r.value)}`)}"></div></div><span class="bar__value">${usd(r.value)}</span></div>`).join("")}</div>`;
  }
  document.addEventListener("mousemove", (e) => {
    const tip = $("#tooltip"); const t = e.target.closest?.("[data-tip]");
    if (!t) { tip.hidden = true; return; }
    tip.textContent = t.dataset.tip; tip.hidden = false;
    tip.style.left = `${e.clientX + 14}px`; tip.style.top = `${e.clientY + 14}px`;
  });

  const views = {
    async overview() {
      const [sales, approvals, inv] = await Promise.all([api("/api/sales/overview"), api("/api/approvals?status=pending"), api("/api/inventory")]);
      let profit = null; try { profit = await api("/api/finance/profit"); } catch {}
      const alerts = inv.items.filter((i) => i.level !== "ok").length;
      const channels = Object.entries(sales.byChannel).map(([label, v]) => ({ label, value: v.revenueCents }));
      return `<p class="mbt-eyebrow">Sales overview</p><h1>Good day.</h1>
        <div class="tiles">
          <div class="tile"><div class="tile__label">Revenue (net of refunds)</div><div class="tile__value">${usd(sales.revenueCents)}</div><div class="tile__note">${sales.orders} orders</div></div>
          <div class="tile"><div class="tile__label">Average order</div><div class="tile__value">${usd(sales.averageOrderCents)}</div></div>
          <div class="tile"><div class="tile__label">Net profit</div><div class="tile__value">${profit ? usd(profit.netProfitCents) : "–"}</div><div class="tile__note">${profit ? `Margin ${pct(profit.marginBps)}` : "Finance access required"}</div></div>
          <div class="tile"><div class="tile__label">Awaiting your approval</div><div class="tile__value">${approvals.items.length}</div><div class="tile__note"><a class="mbt-link" href="#approvals">Open approval center</a></div></div>
          <div class="tile"><div class="tile__label">Stock alerts</div><div class="tile__value">${alerts}</div><div class="tile__note"><a class="mbt-link" href="#inventory">Review inventory</a></div></div>
        </div>
        <h2>Revenue by channel</h2>
        <div class="grid-2"><div class="panel">${bars(channels)}</div>
        <div class="panel"><table><thead><tr><th>Channel</th><th class="num">Orders</th><th class="num">Revenue</th></tr></thead><tbody>
          ${Object.entries(sales.byChannel).map(([c, v]) => `<tr><td>${esc(c)}</td><td class="num">${v.orders}</td><td class="num">${usd(v.revenueCents)}</td></tr>`).join("")}</tbody></table></div></div>`;
    },
    async orders() {
      const { items } = await api("/api/orders");
      return `<p class="mbt-eyebrow">Orders</p><h1>Orders</h1><div class="panel"><table><thead><tr><th>Order</th><th>Channel</th><th>Placed</th><th>Status</th><th>Items</th><th class="num">Subtotal</th><th class="num">Refunded</th></tr></thead><tbody>
        ${items.map((o) => `<tr><td>${esc(o.externalId)}</td><td>${esc(o.channel)}</td><td>${esc(new Date(o.placedAt).toLocaleDateString())}</td><td>${label(o.status)}</td><td>${o.lines.map((l) => `${esc(l.sku)} × ${l.quantity}`).join("<br>")}</td><td class="num">${usd(o.subtotalCents)}</td><td class="num">${o.refundedCents ? usd(o.refundedCents) : "–"}</td></tr>`).join("") || `<tr><td colspan="7" class="empty">No orders yet.</td></tr>`}
        </tbody></table></div>`;
    },
    async inventory() {
      const { items } = await api("/api/inventory");
      return `<p class="mbt-eyebrow">Inventory</p><h1>Inventory</h1><div class="panel"><table><thead><tr><th>SKU</th><th>Product</th><th>Fulfilment</th><th class="num">On hand</th><th class="num">Reserved</th><th class="num">Available</th><th class="num">Reorder point</th><th class="num">Days of cover</th><th>Status</th></tr></thead><tbody>
        ${items.map((i) => `<tr><td>${esc(i.sku)}</td><td>${esc(i.title)}</td><td>${esc(i.fulfillmentMethod)}</td><td class="num">${i.onHand}</td><td class="num">${i.reserved}</td><td class="num">${i.available}</td><td class="num">${i.reorderPoint}</td><td class="num">${i.daysOfCover === null || i.daysOfCover > 9999 ? "∞" : i.daysOfCover}</td><td>${status(i.level)}</td></tr>`).join("")}
        </tbody></table><p class="note">Reorders are never placed automatically. Run the inventory monitor in AI recommendations to raise purchase-order requests for your approval.</p></div>`;
    },
    async research() {
      return `<p class="mbt-eyebrow">Product research</p><h1>Evaluate a product idea</h1>
        <form id="researchForm" class="panel">
          <div class="form-row">
            <label>Title<input class="mbt-input" name="title" required value="Hand-stitched Leather Watch Roll"></label>
            <label>Category<input class="mbt-input" name="category" required value="Leather Goods"></label>
            <label>Landed cost (USD)<input class="mbt-input" name="cost" type="number" step="0.01" min="0" required value="38"></label>
            <label>Target price (USD)<input class="mbt-input" name="price" type="number" step="0.01" min="0.01" required value="165"></label>
          </div>
          <div class="form-row">
            <label>Shipping cost (USD)<input class="mbt-input" name="ship" type="number" step="0.01" min="0" value="8"></label>
            <label>Channel<select class="mbt-input" name="channel"><option>shopify</option><option>amazon</option><option>walmart</option><option>ebay</option></select></label>
            <label>Fee rate (%)<input class="mbt-input" name="fee" type="number" step="0.01" min="0" max="90" value="2.9"></label>
            <label>Fixed fee (USD)<input class="mbt-input" name="fixed" type="number" step="0.01" min="0" value="0.30"></label>
          </div>
          <label class="note field">Supplier notes<textarea class="mbt-input" name="notes" rows="3">Full-grain leather, 3 slots, MOQ 50, 21-day lead time.</textarea></label>
          <p><button class="mbt-btn mbt-btn--primary" type="submit">Evaluate</button></p>
        </form><div id="researchResult" class="result"></div>
        <h2>Evaluate a supplier</h2>
        <form id="supplierForm" class="panel">
          <div class="form-row">
            <label>Supplier<input class="mbt-input" name="supplierName" required maxlength="120" value="Atelier Firenze Pelle"></label>
            <label>Country<input class="mbt-input" name="country" required maxlength="60" value="Italy"></label>
            <label>Category<input class="mbt-input" name="productCategory" required maxlength="80" value="Leather Goods"></label>
            <label>Fulfilment<select class="mbt-input" name="fulfillment"><option value="3pl">3PL warehouse</option><option value="dropship">Dropship</option><option value="in_house">In house</option></select></label>
          </div>
          <div class="form-row">
            <label>Landed unit cost (USD)<input class="mbt-input" name="unitCost" type="number" step="0.01" min="0.01" required value="38"></label>
            <label>Minimum order (units)<input class="mbt-input" name="moq" type="number" step="1" min="1" required value="50"></label>
            <label>Lead time (days)<input class="mbt-input" name="lead" type="number" step="1" min="0" required value="21"></label>
            <label>Payment terms<select class="mbt-input" name="terms"><option value="net30">Net 30</option><option value="deposit">Deposit</option><option value="prepaid">Prepaid</option><option value="net60">Net 60</option><option value="escrow">Escrow</option></select></label>
          </div>
          <div class="form-row">
            <label>On-time rate (%) if known<input class="mbt-input" name="onTime" type="number" step="0.1" min="0" max="100" value="96"></label>
            <label>Defect rate (%) if known<input class="mbt-input" name="defect" type="number" step="0.1" min="0" max="100" value="0.8"></label>
            <label>Target retail price (USD)<input class="mbt-input" name="price" type="number" step="0.01" min="0" value="165"></label>
            <label>Sample approved<select class="mbt-input" name="sample"><option value="yes">Yes</option><option value="no">Not yet</option></select></label>
          </div>
          <label class="note field">Supplier's own description (treated as unverified)<textarea class="mbt-input" name="notes" rows="3">Full-grain vegetable-tanned leather, family workshop since 1962.</textarea></label>
          <p><button class="mbt-btn mbt-btn--primary" type="submit">Evaluate supplier</button></p>
          <p class="note">A recommended supplier becomes a request in the Approval center. Nothing is ordered.</p>
        </form><div id="supplierResult" class="result"></div>`;
    },
    async profit() {
      const [p, products] = await Promise.all([api("/api/finance/profit"), api("/api/products")]);
      const byCh = Object.entries(p.byChannel).map(([label, v]) => ({ label, value: v.netProfitCents }));
      return `<p class="mbt-eyebrow">Profit reporting</p><h1>Profit</h1>
        <div class="tiles">
          <div class="tile"><div class="tile__label">Revenue</div><div class="tile__value">${usd(p.revenueCents)}</div></div>
          <div class="tile"><div class="tile__label">Cost of goods</div><div class="tile__value">${usd(p.cogsCents)}</div></div>
          <div class="tile"><div class="tile__label">Fees + shipping</div><div class="tile__value">${usd(p.feesCents + p.shippingCents)}</div></div>
          <div class="tile"><div class="tile__label">Refunds</div><div class="tile__value">${usd(p.refundsCents)}</div></div>
          <div class="tile"><div class="tile__label">Net profit</div><div class="tile__value">${usd(p.netProfitCents)}</div><div class="tile__note">Margin ${pct(p.marginBps)}</div></div>
        </div>
        <h2>Net profit by channel</h2>
        <div class="grid-2"><div class="panel">${bars(byCh)}</div><div class="panel"><table><thead><tr><th>Channel</th><th class="num">Units</th><th class="num">Revenue</th><th class="num">Net profit</th></tr></thead><tbody>
          ${Object.entries(p.byChannel).map(([c, v]) => `<tr><td>${esc(c)}</td><td class="num">${v.units}</td><td class="num">${usd(v.revenueCents)}</td><td class="num">${usd(v.netProfitCents)}</td></tr>`).join("")}</tbody></table></div></div>
        <h2>Unit economics by product and channel</h2>
        <div class="panel"><table><thead><tr><th>SKU</th><th>Channel</th><th class="num">Price</th><th class="num">Landed</th><th class="num">Fees</th><th class="num">Shipping</th><th class="num">Net / unit</th><th class="num">Margin</th></tr></thead><tbody>
          ${products.items.flatMap((pr) => pr.economics.map((e) => `<tr><td>${esc(pr.sku)}</td><td>${esc(e.channel)}</td><td class="num">${usd(e.sellingPriceCents)}</td><td class="num">${usd(e.landedCostCents)}</td><td class="num">${usd(e.marketplaceFeesCents)}</td><td class="num">${usd(e.shippingCostCents)}</td><td class="num">${usd(e.netProfitCents)}</td><td class="num">${pct(e.marginBps)}</td></tr>`)).join("")}
        </tbody></table></div>`;
    },
    async marketplaces() {
      const m = await api("/api/marketplaces");
      return `<p class="mbt-eyebrow">Marketplace performance</p><h1>Marketplaces</h1>
        <div class="panel"><p>Live marketplace mode: <strong>${m.liveModeEnabled ? "ON" : "OFF"}</strong>. Every write is a dry run until an approved seller account, credentials and your approval are all in place.</p>
        <table><thead><tr><th>Channel</th><th>Route</th><th>API configured</th><th>Seller account approved</th></tr></thead><tbody>
        ${m.channels.map((c) => `<tr><td>${esc(c.channel)}</td><td>${esc(c.route)}</td><td>${c.configured ? "Yes" : "No"}</td><td>${c.sellerApproved ? "Yes" : "Not yet"}</td></tr>`).join("")}</tbody></table></div>`;
    },
    async ai() {
      return `<p class="mbt-eyebrow">AI recommendations</p><h1>AI operations</h1>
        <p class="note">Claude drafts and recommends. Anything that spends money or changes what customers see becomes a request in the Approval center.</p>
        <div class="actions">
          <button class="mbt-btn mbt-btn--primary btn-sm" data-run="inventory-monitor">Inventory monitor</button>
          <button class="mbt-btn mbt-btn--primary btn-sm" data-run="order-monitor">Order monitor</button>
          <button class="mbt-btn mbt-btn--primary btn-sm" data-run="marketing">Marketing ideas</button>
          <button class="mbt-btn mbt-btn--primary btn-sm" data-run="financial-report">Today's financial report</button>
          <button class="mbt-btn mbt-btn--outline btn-sm" data-run="listing">Draft listing: MBT-WAT-0001</button>
          <button class="mbt-btn mbt-btn--outline btn-sm" data-run="support-draft">Sample support draft</button>
        </div><div id="aiResult" class="result"></div>`;
    },
    async approvals() {
      const { items } = await api("/api/approvals");
      const pending = items.filter((a) => a.status === "pending"), rest = items.filter((a) => a.status !== "pending");
      const card = (a) => `<article class="approval">
        <div class="approval__head"><div><span class="mbt-badge mbt-badge--gold">${label(a.category)} · ${label(a.action)} · ${esc(a.risk)} risk</span><p class="approval__summary">${esc(a.summary)}</p></div>
        <div class="approval__amount">${a.amountCents != null ? `<div class="tile__value tile__value--flush">${usd(a.amountCents)}</div>` : ""}${status(a.status)}</div></div>
        <p class="meta">Requested by ${esc(a.requestedBy)} (${esc(a.requestedByRole)}) · ${esc(new Date(a.createdAt).toLocaleString())} · expires ${esc(new Date(a.expiresAt).toLocaleString())}</p>
        <p>${esc(a.rationale)}</p>
        <details><summary class="meta">Exact payload being approved (SHA-256 ${esc(a.payloadHash.slice(0, 12))}…)</summary><pre>${esc(JSON.stringify(a.payload, null, 2))}</pre></details>
        ${a.status === "pending" && me.role === "owner" ? `<div class="actions actions--flush"><button class="mbt-btn mbt-btn--primary btn-sm" data-decide="approve" data-id="${esc(a.id)}">Approve</button><button class="mbt-btn mbt-btn--outline btn-sm" data-decide="reject" data-id="${esc(a.id)}">Reject</button></div>` : ""}
        ${a.decidedBy ? `<p class="meta">Decided by ${esc(a.decidedBy)}${a.decisionNote ? `: “${esc(a.decisionNote)}”` : ""}</p>` : ""}</article>`;
      return `<p class="mbt-eyebrow">Approval center</p><h1>Awaiting your decision</h1>
        ${pending.map(card).join("") || `<p class="empty">Nothing is waiting. Run an AI monitor to generate recommendations.</p>`}
        ${rest.length ? `<h2>History</h2>${rest.map(card).join("")}` : ""}`;
    },
    async users() {
      const { items } = await api("/api/users");
      const people = items.filter((u) => !u.isServiceAccount);
      const services = items.filter((u) => u.isServiceAccount);
      const roleSelect = (u) => `<select class="mbt-input inline-select" aria-label="Role for ${esc(u.displayName)}" data-role-for="${esc(u.id)}" ${u.id === me.id ? "disabled" : ""}>${["owner", "manager", "analyst"].map((r) => `<option value="${r}" ${r === u.role ? "selected" : ""}>${r}</option>`).join("")}</select>`;
      const btn = (action, id, text) => `<button class="mbt-btn mbt-btn--outline btn-sm" type="button" data-user-action="${action}" data-id="${esc(id)}">${text}</button>`;
      return `<p class="mbt-eyebrow">Users and access</p><h1>Users and access</h1>
        <div class="panel"><table><thead><tr><th>Name</th><th>Email</th><th>Role</th><th>2-step</th><th>Last sign-in</th><th>Status</th><th>Actions</th></tr></thead><tbody>
        ${people.map((u) => `<tr><td>${esc(u.displayName)}${u.id === me.id ? " (you)" : ""}</td><td>${esc(u.email)}</td><td>${roleSelect(u)}</td><td>${u.mfaEnabled ? "On" : "Off"}</td>
          <td>${u.lastLoginAt ? esc(new Date(u.lastLoginAt).toLocaleString()) : "Never"}</td><td>${status(u.isActive ? "active" : "deactivated")}</td>
          <td class="row-actions"><div class="actions actions--flush">${u.id === me.id ? "" : [u.isActive ? btn("deactivate", u.id, "Deactivate") : btn("activate", u.id, "Reactivate"), btn("reset", u.id, "Reset password"), btn("revoke", u.id, "Sign out everywhere"), u.mfaEnabled ? btn("mfa-off", u.id, "Turn off two-step") : ""].join("")}</div></td></tr>`).join("")}
        </tbody></table><div id="userResult" role="status"></div></div>
        <h2>Add a person</h2>
        <form id="newUserForm" class="panel"><div class="form-row">
          <label>Name<input class="mbt-input" name="displayName" required minlength="2" maxlength="80"></label>
          <label>Email<input class="mbt-input" name="email" type="email" required maxlength="254"></label>
          <label>Role<select class="mbt-input" name="role"><option value="analyst">analyst</option><option value="manager">manager</option><option value="owner">owner</option></select></label>
          <label>&#8203;<button class="mbt-btn mbt-btn--primary btn-sm" type="submit">Create user</button></label>
        </div><p class="note">A temporary password is shown once. Share it privately; the person changes it after signing in.</p></form>
        <h2>Service accounts</h2>
        <div class="panel"><table><thead><tr><th>Account</th><th>Role</th><th>API tokens</th><th>Actions</th></tr></thead><tbody>
        ${services.map((u) => `<tr><td>${esc(u.displayName)}</td><td>${esc(u.role)}</td>
          <td>${(u.apiTokens ?? []).map((t) => `<div>${esc(t.name)} · ${t.revoked ? "revoked" : `${t.lastUsedAt ? `used ${esc(new Date(t.lastUsedAt).toLocaleDateString())}` : "unused"}${t.expiresAt ? ` · expires ${esc(new Date(t.expiresAt).toLocaleDateString())}` : ""} <button class="mbt-btn mbt-btn--outline btn-sm" type="button" data-revoke-token="${esc(t.id)}" data-id="${esc(u.id)}">Revoke</button>`}</div>`).join("") || "None"}</td>
          <td>${u.isActive ? `<button class="mbt-btn mbt-btn--outline btn-sm" type="button" data-issue-token="${esc(u.id)}">Issue token</button>` : status("deactivated")}</td></tr>`).join("")}
        </tbody></table><p class="note">Tokens are for integrations only and are shown once. People always sign in with email and password.</p></div>`;
    },
    async "ai-usage"() {
      const r = await api("/api/ai/usage");
      if (!r.metered) return `<p class="mbt-eyebrow">AI usage</p><h1>AI usage and limits</h1><p class="empty">Usage metering is off.</p>`;
      const b = r.budget;
      const meter = (spent, limit) => `<div class="meter"><div class="meter__fill${spent >= limit ? " meter__fill--over" : ""}" data-w="${Math.min(100, limit ? (spent / limit) * 100 : 100).toFixed(1)}"></div></div>`;
      const tile = (labelText, s) => `<div class="tile"><div class="tile__label">${labelText}</div><div class="tile__value">${microUsd(s.spentMicroUsd)}</div>${meter(s.spentMicroUsd, s.limitMicroUsd)}<div class="tile__note">of ${microUsd(s.limitMicroUsd)} limit</div></div>`;
      const rows = (kind) => r.breakdown.filter((x) => x.kind === kind).map((x) => `<tr><td>${esc(x.key)}</td><td class="num">${x.totals.runs}</td><td class="num">${num(x.totals.inputTokens)} / ${num(x.totals.outputTokens)}</td><td class="num">${microUsd(x.totals.costMicroUsd)}</td></tr>`).join("") || `<tr><td colspan="4" class="empty">No runs this month.</td></tr>`;
      return `<p class="mbt-eyebrow">AI usage</p><h1>AI usage and limits</h1>
        ${b.blocked ? `<p class="alert">${esc(b.reason)} Claude is paused until the limit resets or you raise it in Railway variables.</p>` : ""}
        <div class="tiles">${tile("This month", b.month)}${tile("Today (UTC)", b.day)}
          <div class="tile"><div class="tile__label">Runs this month</div><div class="tile__value">${r.monthTotals.runs}</div><div class="tile__note">Model ${esc(r.model)}</div></div></div>
        <h2>By service this month</h2>
        <div class="panel"><table><thead><tr><th>Service</th><th class="num">Runs</th><th class="num">Tokens in / out</th><th class="num">Cost</th></tr></thead><tbody>${rows("service")}</tbody></table></div>
        <h2>By model this month</h2>
        <div class="panel"><table><thead><tr><th>Model</th><th class="num">Runs</th><th class="num">Tokens in / out</th><th class="num">Cost</th></tr></thead><tbody>${rows("model")}</tbody></table></div>
        <h2>Recent runs</h2>
        <div class="panel"><table><thead><tr><th>When</th><th>Service</th><th>Status</th><th class="num">Cost</th></tr></thead><tbody>
        ${r.recent.map((x) => `<tr><td>${esc(new Date(x.createdAt).toLocaleString())}</td><td>${esc(x.service)}</td><td>${label(x.status)}</td><td class="num">${microUsd(x.costMicroUsd)}${x.priceKnown ? "" : " *"}</td></tr>`).join("") || `<tr><td colspan="4" class="empty">No runs yet.</td></tr>`}
        </tbody></table>
        <p class="note">Costs are computed from token counts and the published price list, and rounded up. Limits are set by AI_MONTHLY_BUDGET_CENTS and AI_DAILY_BUDGET_CENTS. Also set a spend limit in the Anthropic Console as a second safety net.</p></div>`;
    },
    async integrations() {
      const i = await api("/api/integrations");
      const yes = (v, on = "Connected", off = "Not set up") => `<span class="status status--${v ? "ok" : "pending"}">${esc(v ? on : off)}</span>`;
      const canConfigure = me.permissions.includes("marketplaces:configure");
      return `<p class="mbt-eyebrow">Connections</p><h1>Connections</h1>
        <div class="stack">
          <div class="panel stack"><h2 class="flush">Shopify</h2>
            <p>${yes(i.shopify.configured)} ${i.shopify.storeDomain ? `· ${esc(i.shopify.storeDomain)}` : ""}</p>
            <p class="note">Order webhooks: ${i.shopify.webhooksConfigured ? "verified with your app secret" : "not set up"}. Live writes: ${i.shopify.liveWrites ? "ON" : "OFF (dry run)"}. Checkout stays on Shopify's own checkout.</p>
            ${canConfigure ? `<div class="actions actions--flush"><button class="mbt-btn mbt-btn--primary btn-sm" type="button" data-int="shopify-check" ${i.shopify.configured ? "" : "disabled"}>Test connection</button><button class="mbt-btn mbt-btn--outline btn-sm" type="button" data-int="shopify-sync" ${i.shopify.configured ? "" : "disabled"}>Import last 7 days of orders</button></div>` : ""}
            <div id="intResult" role="status"></div></div>
          <div class="panel stack"><h2 class="flush">Email (Resend)</h2>
            <p>${yes(i.email.provider === "resend", "Sending", "Not set up: emails are written to the server log only")}</p>
            <p class="note">Used for password resets, sign-in alerts, approval requests and the daily summary.</p>
            ${me.permissions.includes("finance:read") ? `<div><button class="mbt-btn mbt-btn--outline btn-sm" type="button" data-int="daily-summary">Send today's summary now</button></div>` : ""}</div>
          <div class="panel stack"><h2 class="flush">Claude</h2>
            <p>${yes(i.ai.model && i.ai.model !== "offline", "Ready", "No API key: AI features run in offline mode")}</p>
            <p class="note">Model ${esc(i.ai.model)}. ${i.ai.metered ? `Spending limits are on. <a class="mbt-link" href="#ai-usage">See usage</a>.` : ""}</p></div>
          <div class="panel stack"><h2 class="flush">Security</h2>
            <p>${yes(i.security.mfaAvailable, "Two-step verification available", "MFA_ENCRYPTION_KEY missing")}</p>
            <p class="note">Two-step verification is required for: ${esc(i.security.mfaRequiredRoles.join(", ") || "nobody")}.</p>
            ${i.security.setupTokenStillSet ? `<p class="alert">Your owner account exists. Delete the OWNER_SETUP_TOKEN variable in Railway: it is no longer needed.</p>` : ""}</div>
        </div>`;
    },
    async activity() {
      const [ops, act] = await Promise.all([api("/api/ops"), api("/api/activity")]);
      return `<p class="mbt-eyebrow">Activity</p><h1>Activity and schedule</h1>
        <div class="panel stack"><h2 class="flush">Emergency stop</h2>
          ${ops.emergencyStop.active
            ? `<p>${status("rejected").replace(/>[^<]*</, ">On<")} since ${when(ops.emergencyStop.changedAt)}${ops.emergencyStop.reason ? `: ${esc(ops.emergencyStop.reason)}` : ""}</p>${me.permissions.includes("ops:resume") ? `<div><button class="mbt-btn mbt-btn--primary btn-sm" type="button" data-ops="resume">Resume operations</button></div>` : ""}`
            : `<p>Off. Claude and scheduled jobs are running within your limits.</p>${me.permissions.includes("ops:stop") ? `<div><button class="mbt-btn stop-btn btn-sm" type="button" data-ops="stop">Emergency stop</button></div>` : ""}`}
          <p class="note">The stop pauses Claude, every scheduled job and execution of approved actions. Signing in, reading data and deciding approvals keep working.</p></div>
        <h2>Scheduled operations</h2>
        <div class="panel"><table><thead><tr><th>Job</th><th>When</th><th>Uses Claude</th><th>Last run</th><th>Result</th></tr></thead><tbody>
        ${ops.jobs.map((j) => `<tr><td>${esc(j.label)}</td><td>${esc(j.schedule)}${j.enabled ? "" : " (not set up)"}</td><td>${j.usesAi ? "Yes" : "No"}</td><td>${when(j.lastRun?.startedAt)}</td><td>${j.lastRun ? `${status(j.lastRun.status === "succeeded" ? "ok" : j.lastRun.status === "failed" ? "rejected" : "pending")} ${esc(j.lastRun.detail ?? "")}` : "Not run yet"}</td></tr>`).join("") || `<tr><td colspan="5" class="empty">No scheduled jobs.</td></tr>`}
        </tbody></table></div>
        <h2>Backups</h2>
        <div class="panel stack">${ops.backup.configured
          ? `<p>${ops.backup.nightlyEmail ? "An encrypted backup is emailed to you every night at 03:00 UTC." : "Nightly email needs Resend. You can download a backup now."}</p><div><button class="mbt-btn mbt-btn--outline btn-sm" type="button" data-ops="backup">Download encrypted backup</button></div>`
          : `<p>Not set up. Add BACKUP_PASSPHRASE in Railway to turn on encrypted backups.</p>`}</div>
        <h2>Recent activity</h2>
        <div class="panel"><table><thead><tr><th>When</th><th>Who</th><th>What</th><th>Subject</th></tr></thead><tbody>
        ${act.events.map((e) => `<tr><td>${when(e.at)}</td><td>${esc(e.actor)}</td><td>${label(e.action)}</td><td>${esc(e.target ?? "")}</td></tr>`).join("") || `<tr><td colspan="4" class="empty">Nothing yet.</td></tr>`}
        </tbody></table></div>`;
    },
    async security() {
      const [codes, sessions] = await Promise.all([
        me.mfaEnabled ? api("/api/me/recovery-codes") : Promise.resolve(null),
        api("/api/me/sessions"),
      ]);
      const mfaPanel = me.mfaEnabled
        ? `<p>On. Signing in asks for a 6-digit code from your authenticator app.</p>
           ${me.mfaCanTurnOff ? "" : `<p class="note">Required for your role, so it cannot be turned off. To move to a new phone or app, replace the authenticator: the current one keeps working until the new one is confirmed.</p>`}
           <div class="actions actions--flush"><button class="mbt-btn mbt-btn--primary btn-sm" type="button" data-sec="replace">Replace authenticator</button>
           ${me.mfaCanTurnOff ? `<button class="mbt-btn mbt-btn--outline btn-sm" type="button" data-mfa="disable">Turn off</button>` : ""}</div>`
        : me.mfaAvailable
          ? `<p>Off. Turn it on so that signing in also needs a 6-digit code from an authenticator app.</p><div><button class="mbt-btn mbt-btn--primary btn-sm" type="button" data-mfa="enroll">Set up</button></div>`
          : `<p>Off. The server administrator must set MFA_ENCRYPTION_KEY before two-step verification can be turned on.</p>`;
      const codesPanel = !me.mfaEnabled ? "" : !codes.available
        ? `<div class="panel stack"><h2 class="flush">Recovery codes</h2><p class="note">Recovery codes are not available on this server.</p></div>`
        : `<div class="panel stack"><h2 class="flush">Recovery codes</h2>
          ${codes.total === 0
            ? `<p class="alert">You have no recovery codes. If your phone is lost or reset, a recovery code is how you sign in. Create them now and keep them somewhere safe.</p>`
            : `<p>${codes.remaining} of ${codes.total} unused, created ${when(codes.createdAt)}.</p>${codes.remaining <= 3 ? `<p class="alert">You are running low on recovery codes. Create a new set.</p>` : ""}`}
          <p class="note">Each code signs in once, in place of the 6-digit code. Creating a new set makes every earlier code stop working.</p>
          <div><button class="mbt-btn mbt-btn--${codes.total === 0 || codes.remaining <= 3 ? "primary" : "outline"} btn-sm" type="button" data-sec="codes">${codes.total === 0 ? "Create recovery codes" : "Create a new set"}</button></div>
          <div id="recoveryArea"></div></div>`;
      const others = sessions.items.filter((x) => !x.current).length;
      const sessionsPanel = `<div class="panel stack"><h2 class="flush">Signed-in devices</h2>
        <div class="table-wrap"><table><thead><tr><th>Device</th><th>Last active</th><th>Signed in</th><th>IP address</th><th></th></tr></thead><tbody>
        ${sessions.items.map((x) => `<tr><td class="${x.current ? "device--current" : ""}">${esc(x.device)}${x.current ? " (this device)" : ""}</td><td>${when(x.lastSeenAt)}</td><td>${when(x.createdAt)}</td><td>${esc(x.ip ?? "–")}</td>
          <td>${x.current ? "" : `<button class="mbt-btn mbt-btn--outline btn-sm" type="button" data-sec="revoke" data-id="${esc(x.id)}" data-device="${esc(x.device)}">Sign out</button>`}</td></tr>`).join("")}
        </tbody></table></div>
        ${others ? `<div><button class="mbt-btn mbt-btn--outline btn-sm" type="button" data-sec="revoke-others">Sign out all other devices</button></div>` : `<p class="note">No other devices are signed in.</p>`}
        <p class="note">To end the session on this device, use Sign out.</p></div>`;
      return `<p class="mbt-eyebrow">Your security</p><h1>Your security</h1>
        <div class="grid-2">
          <form id="passwordForm" class="panel stack">
            <h2 class="flush">Change password</h2>
            <label class="field">Current password<input class="mbt-input" type="password" name="currentPassword" autocomplete="current-password" required maxlength="256"></label>
            <label class="field">New password (12 characters or more)<input class="mbt-input" type="password" name="newPassword" autocomplete="new-password" minlength="12" maxlength="256" required autocapitalize="off" autocorrect="off" spellcheck="false" data-pw="new"></label>
            <label class="field">Type the new password again<input class="mbt-input" type="password" autocomplete="new-password" minlength="12" maxlength="256" required autocapitalize="off" autocorrect="off" spellcheck="false" data-pw="confirm"></label>
            <label class="show-pw"><input type="checkbox" data-show-password> Show passwords</label>
            <div><button class="mbt-btn mbt-btn--primary btn-sm" type="submit">Change password</button></div>
            <p id="passwordResult" class="note" role="status">Changing your password signs out your other sessions.</p>
          </form>
          <div class="panel stack">
            <h2 class="flush">Two-step verification</h2>
            ${mfaPanel}
            <div id="mfaArea"></div>
          </div>
          ${codesPanel}
          ${sessionsPanel}
        </div>`;
    },
  };

  const pre = (o) => `<pre>${esc(JSON.stringify(o, null, 2))}</pre>`;
  function renderAiResult(r) {
    const approvals = r.approvalsRequested?.length ? `<p><strong>${r.approvalsRequested.length} request(s) sent to the <a class="mbt-link" href="#approvals">Approval center</a>.</strong></p>` : "";
    const note = r.aiNote ? `<p class="note">AI status: ${esc(r.aiStatus)}: ${esc(r.aiNote)}</p>` : `<p class="note">AI status: ${esc(r.aiStatus)}</p>`;
    return `<div class="panel"><p class="mbt-eyebrow">${label(r.service)}</p>${note}${approvals}${pre(r.output)}</div>`;
  }
  const AI_BODIES = {
    listing: { sku: "MBT-WAT-0001", channel: "shopify" },
    "support-draft": { ticketId: "T-1001", customerMessage: "Hello, could you tell me when my weekender will arrive? It is a gift for Friday." },
    "financial-report": { date: new Date().toISOString().slice(0, 10) },
  };

  document.addEventListener("click", async (e) => {
    const run = e.target.closest("[data-run]");
    const decide = e.target.closest("[data-decide]");
    const userAction = e.target.closest("[data-user-action]");
    const issue = e.target.closest("[data-issue-token]");
    const revokeToken = e.target.closest("[data-revoke-token]");
    const mfa = e.target.closest("[data-mfa]");
    try {
      if (userAction) {
        const id = encodeURIComponent(userAction.dataset.id);
        const a = userAction.dataset.userAction;
        if (a === "deactivate" && !confirm("Deactivate this person? They are signed out immediately.")) return;
        if (a === "deactivate" || a === "activate") await api(`/api/users/${id}`, { method: "PATCH", body: JSON.stringify({ isActive: a === "activate" }) });
        if (a === "revoke") await api(`/api/users/${id}/revoke-sessions`, { method: "POST" });
        if (a === "mfa-off") await api(`/api/users/${id}/disable-mfa`, { method: "POST" });
        if (a === "reset") {
          if (!confirm("Reset this person's password? Their sessions end and a temporary password is shown once.")) return;
          const r = await api(`/api/users/${id}/reset-password`, { method: "POST" });
          await route();
          $("#userResult").innerHTML = `<p class="note">Temporary password (shown once):</p><p class="secret">${esc(r.temporaryPassword)}</p>`;
          return;
        }
        await route();
      }
      if (issue) {
        const name = prompt("Name for this token (for example: shopify-sync)");
        if (!name) return;
        const r = await api(`/api/users/${encodeURIComponent(issue.dataset.issueToken)}/tokens`, { method: "POST", body: JSON.stringify({ name, expiresInDays: 90 }) });
        await route();
        $("#userResult").innerHTML = `<p class="note">API token for ${esc(name)} (shown once, expires in 90 days):</p><p class="secret">${esc(r.token)}</p>`;
      }
      if (revokeToken) {
        if (!confirm("Revoke this token? Integrations using it stop working.")) return;
        await api(`/api/users/${encodeURIComponent(revokeToken.dataset.id)}/tokens/${encodeURIComponent(revokeToken.dataset.revokeToken)}/revoke`, { method: "POST" });
        await route();
      }
      if (mfa?.dataset.mfa === "enroll") {
        const r = await api("/api/me/mfa/enroll", { method: "POST" });
        $("#mfaArea").innerHTML = `<p class="note">Add this key to your authenticator app (choose "enter a setup key"), then enter the 6-digit code it shows.</p>
          <p class="secret">${esc(r.secret.match(/.{1,4}/g).join(" "))}</p>
          ${otpLink(r.otpauthUri)}
          <form id="mfaConfirmForm" class="stack"><label class="field">6-digit code<input class="mbt-input code-input" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required></label><div><button class="mbt-btn mbt-btn--primary btn-sm" type="submit">Turn on two-step verification</button></div></form>`;
      }
      const sec = e.target.closest("[data-sec]");
      if (sec?.dataset.sec === "replace") {
        const r = await api("/api/me/mfa/replace/begin", { method: "POST" });
        $("#mfaArea").innerHTML = `<div class="stack"><p class="note">1. In your authenticator app, add a new entry with this key (choose "enter a setup key"), or tap the button on this iPhone.</p>
          <p class="secret">${esc(r.secret.match(/.{1,4}/g).join(" "))}</p>
          ${otpLink(r.otpauthUri)}
          <p class="note">2. Enter the 6-digit code shown by the <strong>new</strong> entry. Until you do, your current authenticator keeps working. This expires at ${esc(new Date(r.expiresAt).toLocaleTimeString())}.</p>
          <form id="mfaReplaceForm" class="stack"><input type="hidden" name="pending" value="${esc(r.pending)}">
            <label class="field">6-digit code from the new entry<input class="mbt-input code-input" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required></label>
            <div class="actions actions--flush"><button class="mbt-btn mbt-btn--primary btn-sm" type="submit">Confirm new authenticator</button><button class="mbt-btn mbt-btn--outline btn-sm" type="button" data-sec="replace-cancel">Cancel</button></div></form></div>`;
        $("#mfaArea input[name=code]")?.focus();
        return;
      }
      if (sec?.dataset.sec === "replace-cancel") { $("#mfaArea").innerHTML = `<p class="note">Cancelled. Your current authenticator is unchanged.</p>`; return; }
      if (sec?.dataset.sec === "codes") {
        // One request at a time: a double tap, or a tap while the first request is still running, does nothing.
        if (codesInFlight) return;
        codesInFlight = true; sec.disabled = true;
        let r;
        try {
          const status = await api("/api/me/recovery-codes");
          if (status.total > 0 && !confirm("Create a new set of recovery codes? Every code from the current set stops working immediately.")) return;
          // Say which set this replaces: if another device or tab changed it meanwhile, the server refuses (409).
          r = await api("/api/me/recovery-codes", { method: "POST", body: JSON.stringify({ replaces: status.createdAt }) });
        } catch (err) {
          if (err.status === 409 && err.body?.error === "recovery_codes_changed") { await route(); refreshSecurityNotice(); alert(err.message); return; }
          throw err;
        } finally { codesInFlight = false; sec.disabled = false; }
        await route(); refreshSecurityNotice();
        $("#recoveryArea").innerHTML = `<div class="stack"><p class="alert">Save these codes now: they are shown only once. Store them in a password manager or print them, away from your phone. Each code works once.</p>
          <ul class="recovery-codes" aria-label="Recovery codes">${r.codes.map((c) => `<li>${esc(c)}</li>`).join("")}</ul>
          <div class="actions actions--flush no-print"><button class="mbt-btn mbt-btn--outline btn-sm" type="button" data-sec="copy-codes">Copy all</button><button class="mbt-btn mbt-btn--outline btn-sm" type="button" data-sec="print-codes">Print</button><button class="mbt-btn mbt-btn--primary btn-sm" type="button" data-sec="hide-codes">I have saved them</button></div>
          <p class="note" id="codesCopied" role="status"></p></div>`;
        return;
      }
      if (sec?.dataset.sec === "copy-codes") {
        const text = [...document.querySelectorAll(".recovery-codes li")].map((li) => li.textContent).join("\n");
        try { await navigator.clipboard.writeText(`MBT Global Commerce recovery codes\n${text}`); $("#codesCopied").textContent = "Copied. Paste them into your password manager, then clear the clipboard."; }
        catch { $("#codesCopied").textContent = "Copy is not available here. Select the codes and copy them, or print them."; }
        return;
      }
      if (sec?.dataset.sec === "print-codes") { window.print(); return; }
      if (sec?.dataset.sec === "hide-codes") { $("#recoveryArea").innerHTML = `<p class="note">The codes are hidden and will not be shown again.</p>`; return; }
      if (sec?.dataset.sec === "revoke") {
        if (!confirm(`Sign out ${sec.dataset.device}? That device will need to sign in again.`)) return;
        await api(`/api/me/sessions/${encodeURIComponent(sec.dataset.id)}/revoke`, { method: "POST" });
        await route();
        return;
      }
      if (sec?.dataset.sec === "revoke-others") {
        if (!confirm("Sign out every other device? This device stays signed in.")) return;
        const r = await api("/api/me/sessions/revoke-others", { method: "POST" });
        await route();
        alert(`${r.revoked} device(s) signed out.`);
        return;
      }
      if (mfa?.dataset.mfa === "disable") {
        if (!confirm("Turn off two-step verification for your account?")) return;
        await api("/api/me/mfa/disable", { method: "POST" });
        me = await api("/api/me"); await route();
      }
      const ops = e.target.closest("[data-ops], #stopBtn");
      if (ops) {
        const kind = ops.id === "stopBtn" ? "stop" : ops.dataset.ops;
        if (kind === "stop") {
          const reason = prompt("Emergency stop: Claude, scheduled jobs and approved actions pause until an owner resumes. Reason (optional):");
          if (reason === null) return;
          await api("/api/ops/emergency-stop", { method: "POST", body: JSON.stringify({ reason }) });
        }
        if (kind === "resume") {
          if (!confirm("Resume operations? Scheduled jobs and Claude start again within your spending limits.")) return;
          await api("/api/ops/resume", { method: "POST" });
        }
        if (kind === "backup") {
          const res = await downloadBackup();
          if (!res) return;
        }
        await refreshStop(); await route();
        return;
      }
      const int = e.target.closest("[data-int]");
      if (int) {
        int.disabled = true;
        const out = $("#intResult");
        try {
          if (int.dataset.int === "shopify-check") {
            const r = await api("/api/integrations/shopify/check", { method: "POST" });
            out.innerHTML = r.ok ? `<p class="note">Connected to ${esc(r.shopName)} (${esc(r.domain)}, ${esc(r.currency)}).</p>` : `<p class="form-error">${esc(r.error)}</p>`;
          }
          if (int.dataset.int === "shopify-sync") {
            const r = await api("/api/integrations/shopify/sync", { method: "POST", body: JSON.stringify({ days: 7 }) });
            out.innerHTML = `<p class="note">Fetched ${r.fetched} orders: ${r.created} new, ${r.updated} updated. ${r.issues.length ? `${r.issues.length} need attention.` : ""}</p>${r.issues.length ? pre(r.issues) : ""}`;
          }
          if (int.dataset.int === "daily-summary") {
            const r = await api("/api/notifications/daily-summary", { method: "POST" });
            alert(r.result === "sent" ? "Summary accepted for delivery." : "Summary not emailed: email is not configured on this server.");
          }
        } finally { int.disabled = false; }
        return;
      }
      if (run) {
        run.disabled = true; $("#aiResult").innerHTML = `<p class="note">Running…</p>`;
        const r = await api(`/api/ai/${run.dataset.run}`, { method: "POST", body: JSON.stringify(AI_BODIES[run.dataset.run] ?? {}) });
        $("#aiResult").innerHTML = renderAiResult(r); run.disabled = false; refreshBadge();
      }
      if (decide) {
        const action = decide.dataset.decide;
        const note = prompt(action === "approve" ? "Approval note (optional). This authorises the exact payload shown." : "Reason for rejecting (optional)") ;
        if (note === null) return;
        await api(`/api/approvals/${encodeURIComponent(decide.dataset.id)}/${action}`, { method: "POST", body: JSON.stringify({ note }) });
        route(); refreshBadge();
      }
    } catch (err) { alert(err.message); if (run) run.disabled = false; }
  });

  document.addEventListener("change", async (e) => {
    const sel = e.target.closest("[data-role-for]");
    if (!sel) return;
    try {
      if (!confirm(`Change this person's role to ${sel.value}? They are signed out and get the new permissions at next sign-in.`)) { await route(); return; }
      await api(`/api/users/${encodeURIComponent(sel.dataset.roleFor)}`, { method: "PATCH", body: JSON.stringify({ role: sel.value }) });
      await route();
    } catch (err) { alert(err.message); await route(); }
  });

  document.addEventListener("submit", async (e) => {
    const id = e.target.id;
    if (id === "newUserForm" || id === "passwordForm" || id === "mfaConfirmForm") {
      e.preventDefault();
      const mismatch = passwordMismatch(e.target);
      if (mismatch) { $("#passwordResult").textContent = mismatch; return; }
      const f = Object.fromEntries(new FormData(e.target));
      try {
        if (id === "newUserForm") {
          const r = await api("/api/users", { method: "POST", body: JSON.stringify(f) });
          await route();
          $("#userResult").innerHTML = `<p class="note">${esc(r.user.email)} can now sign in. Temporary password (shown once):</p><p class="secret">${esc(r.temporaryPassword)}</p>`;
        }
        if (id === "passwordForm") {
          await api("/api/me/password", { method: "POST", body: JSON.stringify(f) });
          e.target.reset();
          $("#passwordResult").textContent = "Password changed. Your other sessions were signed out.";
        }
        if (id === "mfaConfirmForm") {
          await api("/api/me/mfa/confirm", { method: "POST", body: JSON.stringify({ code: String(f.code).trim() }) });
          if (!$("#authAlt").hidden) { hideAlt(); return start(); }
          me = await api("/api/me"); await route();
        }
      } catch (err) { alert(err.message); }
      return;
    }
    if (id === "mfaReplaceForm") {
      e.preventDefault();
      const f = Object.fromEntries(new FormData(e.target));
      try {
        const r = await api("/api/me/mfa/replace/confirm", { method: "POST", body: JSON.stringify({ pending: f.pending, code: String(f.code).trim() }) });
        $("#mfaArea").innerHTML = `<p class="note">Done. Your new authenticator is active and the old entry no longer works, so you can delete it from the app.${r.otherSessionsSignedOut ? ` ${r.otherSessionsSignedOut} other device(s) were signed out.` : ""}</p>`;
      } catch (err) { alert(err.message); }
      return;
    }
    if (id === "supplierForm") {
      e.preventDefault();
      const f = Object.fromEntries(new FormData(e.target));
      const c = (v) => Math.round(Number(v) * 100);
      const opt = (v, fn) => (v === "" || v == null ? undefined : fn(v));
      const body = {
        supplierName: f.supplierName, country: f.country, productCategory: f.productCategory, fulfillment: f.fulfillment,
        unitCostCents: c(f.unitCost), moqUnits: Number(f.moq), leadTimeDays: Number(f.lead), paymentTerms: f.terms,
        onTimeRateBps: opt(f.onTime, (v) => Math.round(Number(v) * 100)), defectRateBps: opt(f.defect, (v) => Math.round(Number(v) * 100)),
        sampleApproved: f.sample === "yes", notes: f.notes,
        ...(f.price ? { targetPriceCents: c(f.price), channel: "shopify", feeRateBps: 290, fixedFeeCents: 30 } : {}),
      };
      try {
        const r = await api("/api/ai/supplier-evaluation", { method: "POST", body: JSON.stringify(body) });
        const o = r.output;
        $("#supplierResult").innerHTML = `<div class="tiles tiles--spaced">
          <div class="tile"><div class="tile__label">Score</div><div class="tile__value">${o.score.total}/100</div></div>
          <div class="tile"><div class="tile__label">First order at MOQ</div><div class="tile__value">${usd(o.score.firstOrderCents)}</div></div>
          <div class="tile"><div class="tile__label">Net margin</div><div class="tile__value">${pct(o.score.marginBps)}</div><div class="tile__note">At the target price on Shopify</div></div>
          <div class="tile"><div class="tile__label">Recommendation</div><div class="tile__value">${label(o.recommendation)}</div></div></div>
          ${o.score.blockers.length ? `<p class="alert">${o.score.blockers.map(esc).join("<br>")}</p>` : ""}
          ${renderAiResult(r)}`;
        refreshBadge();
      } catch (err) { alert(err.message); }
      return;
    }
    if (id !== "researchForm") return;
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    const c = (v) => Math.round(Number(v) * 100);
    const body = { candidates: [{ title: f.title, category: f.category, supplierNotes: f.notes, estLandedCostCents: c(f.cost), estShippingCents: c(f.ship), targetPriceCents: c(f.price), channel: f.channel, feeRateBps: Math.round(Number(f.fee) * 100), fixedFeeCents: c(f.fixed) }] };
    try {
      const r = await api("/api/ai/product-research", { method: "POST", body: JSON.stringify(body) });
      const o = r.output[0];
      $("#researchResult").innerHTML = `<div class="tiles tiles--spaced">
        <div class="tile"><div class="tile__label">Net profit / unit</div><div class="tile__value">${usd(o.netProfitCents)}</div></div>
        <div class="tile"><div class="tile__label">Net margin</div><div class="tile__value">${pct(o.marginBps)}</div><div class="tile__note">${o.meetsMarginFloor ? "Meets 30% floor" : "Below 30% floor"}</div></div>
        <div class="tile"><div class="tile__label">Min. price for 30%</div><div class="tile__value">${usd(o.minPriceFor30PctCents)}</div></div>
        <div class="tile"><div class="tile__label">Recommendation</div><div class="tile__value">${label(o.recommendation)}</div></div></div>
        ${renderAiResult(r)}`;
      applyWidths();
    } catch (err) { alert(err.message); }
  });

  // Widths are set through the CSSOM because the CSP forbids inline style attributes.
  const applyWidths = () => {
    document.querySelectorAll("[data-w]").forEach((el) => (el.style.width = `${el.dataset.w}%`));
    // On a phone each table row becomes a card; label every cell with its column heading.
    document.querySelectorAll("#view table").forEach((t) => {
      const heads = [...t.querySelectorAll("thead th")].map((th) => th.textContent.trim());
      t.classList.add("cards");
      t.querySelectorAll("tbody tr").forEach((tr) => [...tr.children].forEach((td, i) => { if (heads[i] && !td.hasAttribute("colspan")) td.dataset.label = heads[i]; }));
    });
  };

  async function refreshStop() {
    try {
      const { emergencyStop: s } = await api("/api/ops");
      const b = $("#stopBanner");
      b.hidden = !s.active;
      b.innerHTML = s.active ? `<strong>Emergency stop is on.</strong> Claude, scheduled jobs and approved actions are paused${s.reason ? `: ${esc(s.reason)}` : "."} ${me.permissions.includes("ops:resume") ? `<a class="mbt-link" href="#activity">Resume</a>` : ""}` : "";
      $("#stopBtn").hidden = s.active || !me.permissions.includes("ops:stop");
    } catch {}
  }
  async function downloadBackup() {
    // POST with JSON like every other change; the response is the encrypted file.
    const send = () => fetch("/api/backups/download", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: "{}" });
    let res = await send();
    if (res.status === 401) { const b = await res.json().catch(() => ({})); if (b.error !== "reauth_required") { showLogin(); return null; } await reauthenticate(); res = await send(); }
    if (!res.ok) { const b = await res.json().catch(() => ({})); throw new Error(b.message || `HTTP ${res.status}`); }
    const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "mbt-backup.mbtbak";
    const url = URL.createObjectURL(await res.blob());
    const a = Object.assign(document.createElement("a"), { href: url, download: name });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    return true;
  }

  async function refreshBadge() {
    try { const { items } = await api("/api/approvals?status=pending"); document.querySelectorAll("[data-badge]").forEach((b) => { b.textContent = items.length; b.hidden = !items.length; }); } catch {}
  }

  let routeTicket = 0;
  async function route() {
    const name = (location.hash.slice(1) || "overview");
    const view = views[name] ?? views.overview;
    if (name === "setup" || name === "forgot" || name.startsWith("reset=")) return;
    document.querySelectorAll("#nav a, .tabbar a").forEach((a) => a.toggleAttribute("aria-current", a.getAttribute("href") === `#${name}`));
    closeMenu(); window.scrollTo(0, 0);
    const ticket = ++routeTicket; // a slower, older render must not overwrite a newer page
    try { const html = await view(); if (ticket === routeTicket) { $("#view").innerHTML = html; applyWidths(); } }
    catch (err) { if (ticket === routeTicket) $("#view").innerHTML = err.status === 403 ? forbidden(name) : `<p class="empty">Could not load: ${esc(err.message)}</p>`; }
  }

  async function start() {
    try { me = await api("/api/me"); } catch { return; }
    if (me.mfaEnrolmentRequired) return showMfaEnrolment();
    hideAlt();
    $("#login").hidden = true; $("#app").hidden = false;
    $("#whoami").textContent = `${me.displayName} · ${me.role}`;
    document.querySelectorAll("[data-perm]").forEach((el) => (el.hidden = !me.permissions.includes(el.dataset.perm)));
    route(); refreshBadge(); refreshStop(); refreshSecurityNotice();
  }
  let recoveryNotice = null;
  /** True while a "create recovery codes" request is running (see the handler: blocks double taps). */
  let codesInFlight = false;
  /** A reminder above every page while the account has no (or few) recovery codes. */
  async function refreshSecurityNotice() {
    const n = $("#securityNotice");
    let text = recoveryNotice;
    recoveryNotice = null;
    try {
      if (!text && me?.mfaEnabled) {
        const c = await api("/api/me/recovery-codes");
        if (c.available && c.total === 0) text = "You have no recovery codes. Without them, a lost phone could lock you out of this account.";
        else if (c.available && c.remaining <= 3) text = `Only ${c.remaining} recovery code(s) left.`;
      }
    } catch { /* the notice is a convenience */ }
    n.hidden = !text;
    n.innerHTML = text ? `${esc(text)} <a class="mbt-link" href="#security">Open Your security</a>` : "";
  }
  function refreshSetupLink() {
    fetch("/api/setup/status", { credentials: "same-origin" }).then((r) => r.json()).then((st) => { $("#setupLink").hidden = !st.needed; }).catch(() => {});
  }
  function showLogin() { refreshSetupLink(); me = null; $("#app").hidden = true; $("#login").hidden = false; $("#view").innerHTML = ""; if (!alt().hidden && !location.hash.match(/^#(setup|forgot|reset=)/)) hideAlt(); }
  const loginError = (msg) => { $("#loginError").textContent = msg; $("#loginError").hidden = false; };

  $("#loginForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const totp = $("#totp").value.trim();
    const second = $("#totpRow").hidden || !totp ? {} : $("#totp").dataset.recovery ? { recoveryCode: totp } : { totp };
    const body = { email: $("#email").value.trim(), password: $("#password").value, ...second };
    let res, data;
    try {
      res = await fetch("/api/auth/login", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      data = await res.json().catch(() => ({}));
    } catch { return loginError("Could not reach the server."); }
    if (res.ok) {
      $("#password").value = ""; setRecoveryMode($("#totp"), false); $("#totpRow").hidden = true; $("#loginError").hidden = true;
      if (typeof data.recoveryCodesRemaining === "number") {
        // Signed in without the phone: go straight to Security to replace the authenticator.
        recoveryNotice = `You signed in with a recovery code. ${data.recoveryCodesRemaining} unused code(s) remain. If your phone is lost, replace your authenticator below${data.recoveryCodesRemaining <= 3 ? " and create a new set of recovery codes" : ""}.`;
        location.hash = "#security";
      }
      return start();
    }
    if (data.error === "invalid_recovery_code") { $("#totp").value = ""; $("#totp").focus(); return loginError(data.message); }
    if (data.error === "mfa_required") { $("#totpRow").hidden = false; $("#totp").focus(); return loginError(data.message); }
    if (data.error === "code_reused" || data.error === "invalid_code") { $("#totpRow").hidden = false; setRecoveryMode($("#totp"), false); $("#totp").focus(); return loginError(data.message); }
    if (res.status === 429) return loginError(`Too many attempts. Try again in ${Math.ceil((data.retryAfterSeconds ?? 60) / 60)} minute(s).`);
    loginError(data.message || "Sign-in failed.");
  });
  $("#logout").addEventListener("click", async () => {
    try { await api("/api/auth/logout", { method: "POST" }); } catch { /* already signed out */ }
    showLogin();
  });
  // ---- phone navigation: "More" opens the full menu as a sheet
  const closeMenu = () => { $("#sidebar").classList.remove("sidebar--open"); $("#moreBtn").setAttribute("aria-expanded", "false"); };
  $("#moreBtn").addEventListener("click", () => {
    const open = !$("#sidebar").classList.contains("sidebar--open");
    $("#sidebar").classList.toggle("sidebar--open", open); $("#moreBtn").setAttribute("aria-expanded", String(open));
  });

  // ---- screens shown before sign-in: owner setup, forgot password, reset link, forced two-step enrolment
  const alt = () => $("#authAlt");
  function showAlt(html) {
    $("#app").hidden = true; $("#login").hidden = false; $("#loginForm").hidden = true;
    alt().innerHTML = `<span class="wordmark"><span class="wordmark__mbt">MBT</span><span class="wordmark__sub">Owner Dashboard</span></span><hr class="mbt-divider">${html}`;
    alt().hidden = false;
    alt().querySelector("input")?.focus();
  }
  function hideAlt() { alt().hidden = true; alt().innerHTML = ""; $("#loginForm").hidden = false; }
  const back = `<p class="login__links"><a href="#" class="login__link" data-back>Back to sign in</a></p>`;
  /** Returns a message if the two new-password boxes in this form differ, otherwise "". */
  function passwordMismatch(form) {
    const a = form.querySelector('[data-pw="new"]'), b = form.querySelector('[data-pw="confirm"]');
    return a && b && a.value !== b.value ? "The two passwords do not match. Type the same new password in both boxes." : "";
  }
  document.addEventListener("change", (e) => {
    if (!e.target.matches("[data-show-password]")) return;
    e.target.closest("form").querySelectorAll("[data-pw]").forEach((i) => { i.type = e.target.checked ? "text" : "password"; });
  });
  const altError = (msg) => { const el = alt().querySelector(".login__error"); el.textContent = msg; el.hidden = false; };
  async function post(path, body) {
    const res = await fetch(path, { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (res.status === 429) throw new Error(`Too many attempts. Try again in ${Math.ceil((data.retryAfterSeconds ?? 60) / 60)} minute(s).`);
    if (!res.ok) throw new Error(data.message || data.issues?.[0]?.message || "Something went wrong.");
    return data;
  }
  const field = (id, text, attrs) => `<label for="${id}" class="mbt-eyebrow mbt-eyebrow--on-dark">${text}</label><input id="${id}" class="mbt-input" ${attrs}>`;
  const CODE_ATTRS = 'inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6"';
  // A new password is typed twice and can be shown, so a typo on a phone keyboard cannot set a password nobody knows.
  const PW_ATTRS = 'type="password" autocomplete="new-password" required minlength="12" maxlength="256" autocapitalize="off" autocorrect="off" spellcheck="false"';
  const newPasswordFields = (id, text) => `${field(id, text, `${PW_ATTRS} data-pw="new"`)}
      ${field(`${id}Confirm`, "Type the new password again", `${PW_ATTRS} data-pw="confirm"`)}
      <label class="show-pw show-pw--on-dark"><input type="checkbox" data-show-password> Show password</label>`;

  let setup = null; // { code, pending, mfaRequired } held in memory only
  async function showSetupCode() {
    setup = null;
    const st = await fetch("/api/setup/status", { credentials: "same-origin" }).then((r) => r.json()).catch(() => ({ needed: true, open: true }));
    if (!st.needed) return showAlt(`<p class="login__lead">The owner account already exists.</p>${back}`);
    if (st.open === false) return showAlt(`<p class="login__lead">Owner setup is closed</p><p class="login__fine">Add the OWNER_SETUP_TOKEN variable to the service in Railway, wait for the redeploy, then try again.</p>${back}`);
    showAlt(`<form data-alt="setup-code" class="login__form"><p class="login__lead">Set up the owner account</p>
      <p class="login__fine">Enter the setup token you saved as OWNER_SETUP_TOKEN in Railway (copy it from the Passwords app). It works only until the owner account exists.</p>
      ${field("setupCode", "Setup token", 'type="password" autocomplete="off" autocapitalize="off" spellcheck="false" required maxlength="200"')}
      <button class="mbt-btn mbt-btn--gold" type="submit">Continue</button><p class="login__error" role="alert" hidden></p>${back}</form>`);
  }
  function showSetupDetails(r) {
    showAlt(`<form data-alt="setup-complete" class="login__form"><p class="login__lead">Your owner account</p>
      ${field("setupName", "Your name", 'autocomplete="name" required minlength="2" maxlength="80"')}
      ${field("setupEmail", "Email", 'type="email" autocomplete="username" autocapitalize="off" required maxlength="254"')}
      ${newPasswordFields("setupPassword", "Password (12 characters or more)")}
      ${r.mfaRequired ? `<p class="login__lead">Two-step verification</p>
        <p class="login__fine">Tap the button to add MBT to your authenticator app (for example Apple Passwords, Google Authenticator or 1Password). If it does not open, choose "enter a setup key" in the app and type the key below.</p>
        ${otpLink(r.otpauthUri)}<p class="secret secret--dark">${esc(r.secret.match(/.{1,4}/g).join(" "))}</p>
        ${field("setupTotp", "6-digit code from the app", `${CODE_ATTRS} required`)}` : ""}
      <button class="mbt-btn mbt-btn--gold" type="submit">Create owner account</button><p class="login__error" role="alert" hidden></p>${back}</form>`);
  }
  function showForgot() {
    showAlt(`<form data-alt="forgot" class="login__form"><p class="login__lead">Reset your password</p>
      <p class="login__fine">Enter your email. If it belongs to an account, a link arrives within a few minutes and works for 30 minutes.</p>
      ${field("forgotEmail", "Email", 'type="email" autocomplete="username" autocapitalize="off" required maxlength="254"')}
      <button class="mbt-btn mbt-btn--gold" type="submit">Send reset link</button><p class="login__error" role="alert" hidden></p><p class="login__fine" data-done hidden></p>${back}</form>`);
  }
  let resetToken = null;
  async function showReset(token) {
    resetToken = token;
    history.replaceState(null, "", location.pathname); // keep the token out of the address bar and history
    let info = { valid: false, mfaRequired: false };
    try { info = await post("/api/auth/password-reset/inspect", { token }); } catch {}
    if (!info.valid) return showAlt(`<p class="login__lead">This reset link has expired or was already used.</p><p class="login__links"><a href="#forgot" class="login__link">Request a new link</a></p>${back}`);
    showAlt(`<form data-alt="reset" class="login__form"><p class="login__lead">Choose a new password</p>
      <p class="login__fine">Tip: create the new password in the Passwords app first, then paste it into both boxes.</p>
      ${newPasswordFields("resetPassword", "New password (12 characters or more)")}
      ${info.mfaRequired ? `${field("resetTotp", "Authenticator code", `${CODE_ATTRS} required`).replace('for="resetTotp"', 'for="resetTotp" id="resetTotpLabel"')}<button type="button" class="login__link link-btn" data-recovery-toggle="resetTotp" data-label="resetTotpLabel">Lost your phone? Use a recovery code</button>` : ""}
      <button class="mbt-btn mbt-btn--gold" type="submit">Save new password</button><p class="login__error" role="alert" hidden></p>${back}</form>`);
  }
  async function showMfaEnrolment() {
    showAlt(`<div class="login__form"><p class="login__lead">Turn on two-step verification</p>
      <p class="login__fine">Your role needs a 6-digit code from an authenticator app at every sign-in. Confirm your password to begin.</p>
      <div><button class="mbt-btn mbt-btn--gold" type="button" data-enrol>Begin</button></div><div id="mfaArea"></div>
      <p class="login__links"><a href="#" class="login__link" data-signout>Sign out</a></p></div>`);
  }

  alt().addEventListener("click", async (e) => {
    if (e.target.closest("[data-back]")) { e.preventDefault(); hideAlt(); history.replaceState(null, "", location.pathname); return; }
    if (e.target.closest("[data-signout]")) { e.preventDefault(); try { await api("/api/auth/logout", { method: "POST" }); } catch {} hideAlt(); showLogin(); return; }
    if (e.target.closest("[data-enrol]")) {
      try {
        const r = await api("/api/me/mfa/enroll", { method: "POST" });
        e.target.closest("[data-enrol]").hidden = true;
        $("#mfaArea").innerHTML = `${otpLink(r.otpauthUri)}<p class="login__fine">Or enter this key in the app:</p><p class="secret secret--dark">${esc(r.secret.match(/.{1,4}/g).join(" "))}</p>
          <form id="mfaConfirmForm" class="login__form"><label class="mbt-eyebrow mbt-eyebrow--on-dark" for="enrolCode">6-digit code</label><input id="enrolCode" class="mbt-input" name="code" ${CODE_ATTRS} required>
          <button class="mbt-btn mbt-btn--gold" type="submit">Turn on</button></form>`;
      } catch (err) { if (err.status !== 403) alert(err.message); }
    }
  });
  alt().addEventListener("submit", async (e) => {
    const kind = e.target.dataset.alt;
    if (!kind) return;
    e.preventDefault();
    const mismatch = passwordMismatch(e.target);
    if (mismatch) return altError(mismatch);
    const btn = e.target.querySelector("button[type=submit]");
    btn.disabled = true;
    try {
      if (kind === "setup-code") {
        const code = $("#setupCode").value.trim();
        const r = await post("/api/setup/begin", { code });
        setup = { code, pending: r.pending, mfaRequired: r.mfaRequired };
        return showSetupDetails(r);
      }
      if (kind === "setup-complete") {
        await post("/api/setup/complete", {
          code: setup.code, displayName: $("#setupName").value.trim(), email: $("#setupEmail").value.trim(), password: $("#setupPassword").value,
          ...(setup.mfaRequired ? { pending: setup.pending, totp: $("#setupTotp").value.trim() } : {}),
        });
        setup = null; hideAlt(); history.replaceState(null, "", location.pathname);
        return start();
      }
      if (kind === "forgot") {
        const r = await post("/api/auth/password-reset/request", { email: $("#forgotEmail").value.trim() });
        const done = e.target.querySelector("[data-done]"); done.textContent = r.message; done.hidden = false;
        return;
      }
      if (kind === "reset") {
        const totp = $("#resetTotp")?.value.trim();
        await post("/api/auth/password-reset/confirm", { token: resetToken, newPassword: $("#resetPassword").value, ...(totp ? { totp } : {}) });
        resetToken = null;
        showAlt(`<p class="login__lead">Password changed.</p><p class="login__fine">All other sessions were signed out. Sign in with your new password. If you are asked for a code, wait for a new one: the code you just used works only once.</p>${back}`);
        return;
      }
    } catch (err) { altError(err.message); }
    finally { if (document.contains(btn)) btn.disabled = false; }
  });

  function authRoute() {
    const h = location.hash.slice(1);
    if (h === "setup") { showSetupCode(); return true; }
    if (h === "forgot") { showForgot(); return true; }
    if (h.startsWith("reset=")) { showReset(decodeURIComponent(h.slice(6))); return true; }
    return false;
  }
  window.addEventListener("hashchange", () => (me ? route() : authRoute()));
  if (!authRoute()) start();
  // Offer the setup link only while no owner exists.
  refreshSetupLink();
})();
