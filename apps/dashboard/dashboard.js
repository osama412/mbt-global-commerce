// MBT owner dashboard. Plain JS, no dependencies. Every value is escaped before it reaches the DOM.
(() => {
  const $ = (s) => document.querySelector(s);
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const usd = (cents) => cents == null ? "–" : new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100);
  const pct = (bps) => bps == null ? "–" : `${(bps / 100).toFixed(1)}%`;
  const label = (s) => esc(String(s).replace(/_/g, " "));
  const status = (s) => `<span class="status status--${esc(s)}">${label(s)}</span>`;
  let token = sessionStorage.getItem("mbt-token");
  let me = null;

  async function api(path, opts = {}) {
    const res = await fetch(path, { ...opts, headers: { Authorization: `Bearer ${token}`, ...(opts.body ? { "Content-Type": "application/json" } : {}) } });
    if (res.status === 401) { logout(); throw new Error("Session expired"); }
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(body.message || body.error || `HTTP ${res.status}`), { status: res.status, body });
    return body;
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
        </form><div id="researchResult" class="result"></div>`;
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
    try {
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

  document.addEventListener("submit", async (e) => {
    if (e.target.id !== "researchForm") return;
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
  const applyWidths = () => document.querySelectorAll("[data-w]").forEach((el) => (el.style.width = `${el.dataset.w}%`));

  async function refreshBadge() {
    try { const { items } = await api("/api/approvals?status=pending"); const b = $("#pendingBadge"); b.textContent = items.length; b.hidden = !items.length; } catch {}
  }

  async function route() {
    const name = (location.hash.slice(1) || "overview");
    const view = views[name] ?? views.overview;
    document.querySelectorAll("#nav a").forEach((a) => a.toggleAttribute("aria-current", a.getAttribute("href") === `#${name}`));
    try { $("#view").innerHTML = await view(); applyWidths(); }
    catch (err) { $("#view").innerHTML = err.status === 403 ? forbidden(name) : `<p class="empty">Could not load: ${esc(err.message)}</p>`; }
  }

  async function start() {
    try { me = await api("/api/me"); } catch { return; }
    $("#login").hidden = true; $("#app").hidden = false;
    $("#whoami").textContent = `${me.displayName} · ${me.role}`;
    route(); refreshBadge();
  }
  function logout() { sessionStorage.removeItem("mbt-token"); token = null; $("#app").hidden = true; $("#login").hidden = false; }

  $("#loginForm").addEventListener("submit", async (e) => {
    e.preventDefault(); token = $("#token").value.trim();
    try { me = await api("/api/me"); sessionStorage.setItem("mbt-token", token); $("#token").value = ""; $("#loginError").hidden = true; start(); }
    catch { $("#loginError").textContent = "That token was not recognised."; $("#loginError").hidden = false; }
  });
  $("#logout").addEventListener("click", logout);
  window.addEventListener("hashchange", route);
  if (token) start();
})();
