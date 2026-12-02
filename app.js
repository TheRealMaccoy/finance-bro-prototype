"use strict";

/*
 * Finance Bro: clickable prototype (AI-generated for rapid prototyping, not the submitted extension).
 *
 * One page simulates three parts of the real extension:
 *   - a fictional shop (the page a content script would run on)
 *   - the content-script UI: the budget banner and the add-to-cart / checkout interruptions
 *   - the toolbar popup: Inbox, Trends, Budget, Settings
 * Data comes from mock/*.json, shaped like the finance-bro-backend responses.
 */

const STORAGE_KEY = "finance-bro-proto-v1";
const TIMER_SECONDS = 10;
const STORE = "Corner Shop";
const HOST = "cornershop.example";
const SAVED_OUTCOMES = new Set(["declined", "abandoned"]);

const DEFAULT_SETTINGS = {
  interruptShopping: true,
  interruptCheckout: true,
  cartTimer: false,
  checkoutTimer: true,
};

const DEFAULT_BUDGET = {
  goalTitle: "Save for a trip in March",
  goalText: "I keep buying gadgets and novelty stuff I never use.",
  amount: 300,
  cadence: "monthly",
};

const CADENCE = {
  daily: { adj: "Daily", span: "today" },
  weekly: { adj: "Weekly", span: "this week" },
  monthly: { adj: "Monthly", span: "this month" },
};

const ALERT_KIND = {
  "check-in": "Budget check-in",
  checkout: "Checkout alert",
  skipped: "Purchase skipped",
  purchase: "Order placed",
};

// ---------- small helpers ----------

const $ = (sel) => document.querySelector(sel);

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function money(cents) {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const value = (abs / 100).toLocaleString("en-US", {
    minimumFractionDigits: abs % 100 ? 2 : 0,
    maximumFractionDigits: 2,
  });
  return `${sign}$${value}`;
}

const wholeDollars = (cents) => `$${Math.round(cents / 100)}`;
const sum = (list, pick) => list.reduce((total, x) => total + pick(x), 0);
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const initials = (name) => name.split(" ").slice(0, 2).map((w) => w[0]).join("");

function today() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}
function daysAgo(n) {
  const d = today();
  d.setDate(d.getDate() - n);
  return d;
}
function startOfWeek() {
  // budget weeks run Monday to Sunday, like the backend
  const d = today();
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d;
}
const startOfMonth = () => new Date(today().getFullYear(), today().getMonth(), 1);
const iso = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
function parseISODate(s) {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(y, m - 1, d);
}
function timeAgo(ms) {
  const mins = Math.round((Date.now() - ms) / 60000);
  if (mins < 1) return "Just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} hr ago`;
  return new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

// ---------- state ----------

let mock = null; // { products, purchases, nudges }
let state = null; // persisted per browser in localStorage
let popupOpen = false;
let modalTimer = null;
let modalDismiss = null;
let toastTimer = null;

function freshState() {
  return {
    version: 1,
    settings: { ...DEFAULT_SETTINGS },
    budget: { ...DEFAULT_BUDGET },
    purchases: structuredClone(mock.purchases),
    nudges: structuredClone(mock.nudges),
    cart: [],
    alerts: [],
    view: { name: "home" },
    popupTab: "inbox",
    nextId: 1,
  };
}

function save() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // storage blocked (private window etc.): the demo still works, it just won't remember
  }
}

function loadSaved() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
    return saved && saved.version === 1 ? saved : null;
  } catch {
    return null;
  }
}

const productById = (id) => mock.products.find((p) => p.id === id);

// ---------- budget math ----------

function windowStart(cadence) {
  if (cadence === "daily") return today();
  if (cadence === "weekly") return startOfWeek();
  return startOfMonth();
}

function spentSince(start) {
  return sum(
    state.purchases.filter((p) => parseISODate(p.purchased_on) >= start),
    (p) => p.total_cents,
  );
}

function budgetStatus() {
  const { amount, cadence } = state.budget;
  const amountCents = amount * 100;
  const spent = spentSince(windowStart(cadence));
  return { amount: amountCents, spent, left: amountCents - spent, cadence, ...CADENCE[cadence] };
}

function leftText(cents) {
  return cents >= 0 ? `${money(cents)} left` : `${money(-cents)} over`;
}

// Which product keyword (if any) shows up in the user's goal text.
function matchKeyword(text, product) {
  const lower = text.toLowerCase();
  return product.keywords.find((k) => {
    const pattern = k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`\\b${pattern}\\b`).test(lower);
  });
}
const goalText = () => `${state.budget.goalTitle} ${state.budget.goalText}`;
const flaggedBy = (product) => matchKeyword(goalText(), product);

function categoriesMatching(text) {
  return [...new Set(mock.products.filter((p) => matchKeyword(text, p)).map((p) => p.category))];
}

// ---------- recording events ----------

function addAlert(kind, title, body) {
  state.alerts.unshift({ id: state.nextId++, kind, title, body, at: Date.now(), unread: true });
}

// Mirrors POST /v1/nudges/{id}/outcome: declined and abandoned count as money saved.
function recordNudge(stage, items, outcome) {
  state.nudges.push({
    nudge_id: `n-local-${state.nextId++}`,
    created_at: new Date().toISOString(),
    stage,
    site: HOST,
    cart_total_cents: sum(items, (i) => i.price_cents),
    cart_item_names: items.map((i) => i.name),
    outcome,
  });
}

function seedCheckIn() {
  const b = budgetStatus();
  addAlert("check-in", `${money(b.spent)} spent so far ${b.span}`, `${leftText(b.left)} of your ${money(b.amount)} ${b.adj.toLowerCase()} budget.`);
}

// ---------- navigation ----------

function go(name, extra = {}) {
  state.view = { name, ...extra };
  save();
  renderAll();
  $("#viewport").scrollIntoView({ block: "nearest" });
}

function back() {
  go(state.view.name === "checkout" ? "cart" : "home");
}

// ---------- shop pages ----------

function shopNav() {
  return `<nav class="shop-nav">
    <button class="logo" data-action="go" data-view="home">${STORE}</button>
    <button class="btn" data-action="go" data-view="cart">Cart (${state.cart.length})</button>
  </nav>`;
}

function homePage() {
  const cards = mock.products
    .map(
      (p) => `<button class="card" data-action="open-product" data-id="${p.id}">
        <div class="thumb" aria-hidden="true">${initials(p.name)}</div>
        <span class="card-name">${esc(p.name)}</span>
        <span>${money(p.price_cents)}</span>
      </button>`,
    )
    .join("");
  return `${shopNav()}
    <header class="shop-head">
      <p class="eyebrow">Fictional store for the demo</p>
      <h1>Everyday things</h1>
      <p class="muted">Open any product. Items that match your budget goals get a second look.</p>
    </header>
    <div class="grid">${cards}</div>`;
}

function productPage(p) {
  const kw = flaggedBy(p);
  const note = kw
    ? `Demo note: your goals mention “${esc(kw)}”, so Add to cart will ask first${state.settings.interruptShopping ? "" : " (turned off in Settings)"}.`
    : "Demo note: this item doesn't match your goals, so Add to cart goes straight through.";
  return `${shopNav()}
    <div class="product">
      <div class="thumb big" aria-hidden="true">${initials(p.name)}</div>
      <div>
        <p class="eyebrow">${esc(p.category)}</p>
        <h1>${esc(p.name)}</h1>
        <p class="price">${money(p.price_cents)}</p>
        <p>${esc(p.blurb)}</p>
        <div class="row">
          <button class="btn primary" data-action="add-to-cart" data-id="${p.id}">Add to cart</button>
          <button class="btn" data-action="go" data-view="home">Keep browsing</button>
        </div>
        <p class="demo-note">${note}</p>
      </div>
    </div>`;
}

function cartPage() {
  const items = state.cart;
  const body = items.length
    ? items
        .map(
          (item, i) => `<div class="line-item">
            <div><div class="name">${esc(item.name)}</div><div class="hint">${esc(item.category)}</div></div>
            <div class="row" style="align-items:center">
              <strong>${money(item.price_cents)}</strong>
              <button class="btn link" data-action="remove-item" data-index="${i}">Remove</button>
            </div>
          </div>`,
        )
        .join("") +
      `<div class="total-row"><span>Order total</span><span>${money(sum(items, (i) => i.price_cents))}</span></div>
       <button class="btn primary" data-action="go" data-view="checkout">Go to checkout</button>`
    : `<p class="muted">Your cart is empty.</p>
       <div class="row" style="margin-top:14px"><button class="btn" data-action="go" data-view="home">Browse the shop</button></div>`;
  return `${shopNav()}<section class="panel"><h1>Your cart</h1>${body}</section>`;
}

function checkoutPage() {
  const items = state.cart;
  if (!items.length) return cartPage();
  const lines = items
    .map((i) => `<div class="line-item"><span>${esc(i.name)}</span><strong>${money(i.price_cents)}</strong></div>`)
    .join("");
  return `${shopNav()}
    <section class="panel">
      <h1>Checkout</h1>
      <div class="kv">
        <span class="muted">Ship to</span><span>Sample address</span>
        <span class="muted">Pay with</span><span>Sample card</span>
      </div>
      ${lines}
      <div class="total-row"><span>Total</span><span>${money(sum(items, (i) => i.price_cents))}</span></div>
      <div class="row">
        <button class="btn primary" data-action="place-order">Place order</button>
        <button class="btn" data-action="go" data-view="cart">Back to cart</button>
      </div>
    </section>`;
}

function donePage() {
  const b = budgetStatus();
  return `${shopNav()}
    <section class="panel">
      <p class="eyebrow">Order ${esc(state.view.order || "")}</p>
      <h1>Order placed</h1>
      <p>Finance Bro added it to your spending: ${leftText(b.left)} ${b.span}.</p>
      <div class="row" style="margin-top:16px"><button class="btn" data-action="go" data-view="home">Keep shopping</button></div>
    </section>`;
}

function renderPage() {
  const v = state.view;
  let html;
  let path = "/";
  if (v.name === "product" && productById(v.id)) {
    html = productPage(productById(v.id));
    path = `/p/${v.id}`;
  } else if (v.name === "cart") {
    html = cartPage();
    path = "/cart";
  } else if (v.name === "checkout") {
    html = checkoutPage();
    path = state.cart.length ? "/checkout" : "/cart";
  } else if (v.name === "done") {
    html = donePage();
    path = "/order/confirmed";
  } else {
    html = homePage();
  }
  $("#page").innerHTML = html;
  $("#url").textContent = HOST + path;
}

// ---------- content script UI: banner ----------

function renderBanner() {
  const v = state.view;
  const product = v.name === "product" ? productById(v.id) : null;
  if (!product || !state.settings.interruptShopping || v.bannerDismissed) {
    $("#banner").innerHTML = "";
    return;
  }
  const b = budgetStatus();
  const after = b.left - product.price_cents;
  const headline = b.left >= 0 ? `You have ${money(b.left)} left in your ${b.adj.toLowerCase()} budget.` : `You're ${money(-b.left)} over your ${b.adj.toLowerCase()} budget.`;
  const detail = after >= 0 ? `This item would leave you ${money(after)} ${b.span}.` : `This ${money(product.price_cents)} item would put you ${money(-after)} over.`;
  $("#banner").innerHTML = `<div class="fb-banner" role="region" aria-label="Finance Bro budget">
    <div class="msg"><span class="eyebrow">Finance Bro</span><strong>${headline}</strong><span class="muted">${detail}</span></div>
    <div class="row">
      <button class="btn" data-action="banner-leave">Leave page</button>
      <button class="btn primary" data-action="banner-dismiss">Got it</button>
    </div>
  </div>`;
}

// ---------- content script UI: interruption modal ----------

function openModal({ eyebrow, title, bodyHtml, primary, secondary, onDismiss, timer }) {
  closeModal();
  closePopup();
  $("#modal-root").innerHTML = `<div class="fb-overlay">
    <div class="fb-modal" role="dialog" aria-modal="true" aria-labelledby="fbModalTitle">
      <p class="fb-brand">Finance Bro</p>
      ${eyebrow ? `<p class="eyebrow">${esc(eyebrow)}</p>` : ""}
      <h2 id="fbModalTitle">${esc(title)}</h2>
      <div class="fb-modal-body">${bodyHtml}</div>
      <p class="timer-note" id="timerNote" hidden></p>
      <div class="fb-actions">
        <button class="btn" id="modalSecondary">${esc(secondary.label)}</button>
        <button class="btn primary" id="modalPrimary"></button>
      </div>
    </div>
  </div>`;

  const primaryBtn = $("#modalPrimary");
  const note = $("#timerNote");
  let remaining = timer ? TIMER_SECONDS : 0;
  const paint = () => {
    primaryBtn.disabled = remaining > 0;
    primaryBtn.textContent = remaining > 0 ? `${primary.label} (${remaining})` : primary.label;
    note.hidden = !timer;
    note.textContent =
      remaining > 0
        ? `Cool-off: ${remaining} second${remaining === 1 ? "" : "s"} to think it over.`
        : "Cool-off done. It's your call.";
  };
  paint();
  if (remaining > 0) {
    modalTimer = setInterval(() => {
      remaining -= 1;
      paint();
      if (remaining <= 0) {
        clearInterval(modalTimer);
        modalTimer = null;
      }
    }, 1000);
  }

  $("#modalSecondary").addEventListener("click", () => {
    closeModal();
    secondary.run();
  });
  primaryBtn.addEventListener("click", () => {
    if (remaining > 0) return;
    closeModal();
    primary.run();
  });
  modalDismiss = onDismiss;
  $("#modalSecondary").focus();
}

function closeModal() {
  if (modalTimer) clearInterval(modalTimer);
  modalTimer = null;
  modalDismiss = null;
  $("#modal-root").innerHTML = "";
}

function impactLines(cents) {
  const b = budgetStatus();
  const after = b.left - cents;
  if (b.left < 0) {
    return `<p>You're already ${money(-b.left)} over your ${b.adj.toLowerCase()} budget. This adds ${money(cents)}.</p>`;
  }
  if (after < 0) {
    return `<p>You have ${money(b.left)} left ${b.span}. This puts you <strong>${money(-after)} over</strong>.</p>`;
  }
  return `<p>You'd have ${money(after)} left ${b.span}.</p>`;
}

// ---------- shop actions ----------

function addToCart(product) {
  state.cart.push({ id: product.id, name: product.name, price_cents: product.price_cents, category: product.category });
  save();
  renderAll();
  toast(`Added ${product.name} to cart`);
}

function onAddToCart(product) {
  const kw = flaggedBy(product);
  if (!state.settings.interruptShopping || !kw) {
    addToCart(product);
    return;
  }
  openModal({
    eyebrow: `Goal: ${state.budget.goalTitle}`,
    title: `Do you really want to buy “${product.name}”?`,
    bodyHtml: `${impactLines(product.price_cents)}<p class="muted">Your goals mention “${esc(kw)}”.</p>`,
    timer: state.settings.cartTimer,
    secondary: {
      label: "Never mind",
      run: () => {
        recordNudge("cart", [product], "declined");
        addAlert("skipped", `Skipped ${product.name}`, `${money(product.price_cents)} set aside. Not added to spending.`);
        save();
        renderAll();
        toast(`Skipped. ${money(product.price_cents)} set aside.`);
      },
    },
    primary: {
      label: "Add to cart",
      run: () => {
        recordNudge("cart", [product], "proceeded");
        addToCart(product);
      },
    },
    onDismiss: () => {
      recordNudge("cart", [product], "dismissed");
      save();
    },
  });
}

function placeOrder() {
  const items = state.cart;
  const total = sum(items, (i) => i.price_cents);
  const order = `CS-${1000 + state.nextId++}`;
  // one purchase per item so the category breakdown stays accurate
  items.forEach((i) => {
    state.purchases.push({
      id: `p-local-${state.nextId++}`,
      source: "extension",
      source_ref: order,
      merchant: STORE,
      total_cents: i.price_cents,
      currency: "USD",
      purchased_on: iso(today()),
      category: i.category,
      items: [{ name: i.name, quantity: 1, unit_price_cents: i.price_cents }],
    });
  });
  state.cart = [];
  const b = budgetStatus();
  addAlert("purchase", `${money(total)} added to spending`, `${leftText(b.left)} ${b.span}.`);
  go("done", { order });
}

function onPlaceOrder() {
  const items = [...state.cart];
  if (!items.length) return;
  if (!state.settings.interruptCheckout) {
    placeOrder();
    return;
  }
  const total = sum(items, (i) => i.price_cents);
  const b = budgetStatus();
  const after = b.left - total;
  const headline = after < 0 ? `${money(-after)} over budget` : `${money(total)} of your ${money(b.left)} left`;
  const flagged = items.filter((i) => flaggedBy(productById(i.id)));

  addAlert("checkout", headline, `This ${money(total)} cart would take you to ${money(b.spent + total)} of ${money(b.amount)}.`);
  save();
  renderBadge();

  openModal({
    eyebrow: "Before you check out",
    title: headline,
    bodyHtml:
      `<p>Your ${b.adj.toLowerCase()} spending would go from ${money(b.spent)} to ${money(b.spent + total)} (budget ${money(b.amount)}).</p>` +
      (flagged.length ? `<p class="muted">Matches your goals: ${flagged.map((i) => esc(i.name)).join(", ")}.</p>` : ""),
    timer: state.settings.checkoutTimer,
    secondary: {
      label: "Not now",
      run: () => {
        recordNudge("checkout", items, "declined");
        addAlert("skipped", "Checkout skipped", `${money(total)} set aside. No order was placed.`);
        state.cart = [];
        go("home");
        toast(`No order placed. ${money(total)} set aside.`);
      },
    },
    primary: {
      label: "Place order",
      run: () => {
        recordNudge("checkout", items, "proceeded");
        placeOrder();
      },
    },
    onDismiss: () => {
      recordNudge("checkout", items, "dismissed");
      save();
    },
  });
}

// ---------- toolbar popup ----------

const POPUP_TABS = [
  ["inbox", "Inbox"],
  ["trends", "Trends"],
  ["budget", "Budget"],
  ["settings", "Settings"],
];

function openPopup() {
  popupOpen = true;
  $("#popup").hidden = false;
  $("#extBtn").setAttribute("aria-expanded", "true");
  renderPopup();
}

function closePopup() {
  popupOpen = false;
  $("#popup").hidden = true;
  $("#extBtn").setAttribute("aria-expanded", "false");
}

function renderPopup() {
  if (!popupOpen) return;
  const tab = state.popupTab;
  const unread = state.alerts.filter((a) => a.unread).length;
  const panels = { inbox: inboxPanel, trends: trendsPanel, budget: budgetPanel, settings: settingsPanel };
  $("#popup").innerHTML = `
    <div class="pop-head">
      <strong>Finance Bro</strong>
      <button class="icon-btn" data-action="popup-close" aria-label="Close">&times;</button>
    </div>
    <div class="pop-tabs" role="tablist">
      ${POPUP_TABS.map(
        ([id, label]) =>
          `<button role="tab" aria-selected="${id === tab}" data-action="popup-tab" data-tab="${id}">${label}${id === "inbox" && unread ? ` (${unread})` : ""}</button>`,
      ).join("")}
    </div>
    <div class="pop-body" role="tabpanel">${panels[tab]()}</div>`;

  if (tab === "inbox" && unread) {
    // viewing the inbox marks everything read (the "new" tags stay until the next render)
    state.alerts.forEach((a) => (a.unread = false));
    save();
    renderBadge();
  }
}

function inboxPanel() {
  const b = budgetStatus();
  const unread = state.alerts.filter((a) => a.unread).length;
  const list = state.alerts.length
    ? state.alerts
        .slice(0, 8)
        .map(
          (a) => `<article class="alert ${a.unread ? "unread" : ""}">
            <p class="eyebrow">${ALERT_KIND[a.kind]}${a.unread ? " · New" : ""}</p>
            <p class="alert-title">${esc(a.title)}</p>
            <p class="alert-body">${esc(a.body)}</p>
            <p class="hint">${timeAgo(a.at)}</p>
          </article>`,
        )
        .join("")
    : `<p class="hint">Nothing yet. Alerts show up here when Finance Bro steps in.</p>`;
  const pct = b.amount ? Math.min(100, Math.round((b.spent / b.amount) * 100)) : 0;
  return `
    <section class="pop-section">
      <p class="section-label">${unread ? `${unread} unread` : "Alerts"}</p>
      ${list}
    </section>
    <section class="pop-section">
      <div class="meter-head"><span>${b.adj} budget</span><span>${leftText(b.left)}</span></div>
      <div class="meter" role="img" aria-label="${pct}% of budget used"><span style="width:${pct}%"></span></div>
      <p class="hint">${money(b.spent)} of ${money(b.amount)} used ${b.span}</p>
    </section>`;
}

function hrows(rows) {
  if (!rows.length) return `<p class="hint">Nothing yet.</p>`;
  const max = Math.max(...rows.map((r) => r.cents), 1);
  return rows
    .map(
      (r) => `<div class="hrow">
        <span>${esc(r.label)}</span>
        <span class="htrack"><span class="hfill" style="width:${(r.cents / max) * 100}%"></span></span>
        <span class="amt">${wholeDollars(r.cents)}</span>
      </div>`,
    )
    .join("");
}

function trendsPanel() {
  const b = budgetStatus();

  const days = Array.from({ length: 7 }, (_, i) => {
    const d = daysAgo(6 - i);
    const cents = sum(state.purchases.filter((p) => p.purchased_on === iso(d)), (p) => p.total_cents);
    return { d, cents };
  });
  const maxDay = Math.max(...days.map((x) => x.cents), 1);
  const bars = days
    .map(
      (x, i) => `<div class="bar-col">
        <span class="bar-val">${x.cents ? wholeDollars(x.cents) : ""}</span>
        <span class="bar ${i === 6 ? "today" : ""}" style="height:${Math.round((x.cents / maxDay) * 90) + 2}px"></span>
      </div>`,
    )
    .join("");
  const labels = days
    .map((x, i) => `<span>${i === 6 ? "Today" : x.d.toLocaleDateString("en-US", { weekday: "short" })}</span>`)
    .join("");

  const weeks = [0, 1, 2, 3].map((i) => {
    const start = startOfWeek();
    start.setDate(start.getDate() - 7 * i);
    const end = new Date(start);
    end.setDate(end.getDate() + 7);
    const cents = sum(
      state.nudges.filter((n) => {
        const t = new Date(n.created_at);
        return SAVED_OUTCOMES.has(n.outcome) && t >= start && t < end;
      }),
      (n) => n.cart_total_cents,
    );
    const label = i === 0 ? "This week" : i === 1 ? "Last week" : start.toLocaleDateString("en-US", { month: "short", day: "numeric" });
    return { label, cents };
  });

  const byCategory = {};
  state.purchases
    .filter((p) => parseISODate(p.purchased_on) >= windowStart(b.cadence))
    .forEach((p) => {
      const c = p.category || "other";
      byCategory[c] = (byCategory[c] || 0) + p.total_cents;
    });
  const categories = Object.entries(byCategory)
    .map(([label, cents]) => ({ label: cap(label), cents }))
    .sort((a, b2) => b2.cents - a.cents);

  return `
    <section class="pop-section stats">
      <div class="stat"><p class="hint">Spent ${b.span}</p><p class="val">${money(b.spent)}</p></div>
      <div class="stat"><p class="hint">Saved this week</p><p class="val">${money(weeks[0].cents)}</p></div>
    </section>
    <section class="pop-section">
      <p class="section-label">Last 7 days</p>
      <div class="bars" role="img" aria-label="Spending for each of the last 7 days">${bars}</div>
      <div class="bar-labels">${labels}</div>
    </section>
    <section class="pop-section">
      <p class="section-label">Saved each week</p>
      ${hrows(weeks)}
    </section>
    <section class="pop-section">
      <p class="section-label">Spending by category, ${b.span}</p>
      ${hrows(categories)}
      <p class="hint" style="margin-top:12px">Saved is the value of items you skipped after a Finance Bro check. It's an estimate, not confirmed savings.</p>
    </section>`;
}

function matchPreview(text) {
  const cats = categoriesMatching(text);
  return cats.length
    ? `<p class="hint">Finance Bro will check in before you buy:</p>${cats.map((c) => `<span class="chip">${esc(c)}</span>`).join("")}`
    : `<p class="hint">No shop categories match yet. Try words like “gadgets”, “clothes” or “snacks”.</p>`;
}

function budgetPanel() {
  const b = state.budget;
  return `<form id="budgetForm" novalidate>
    <div class="field">
      <label for="goalTitle">Budget goal</label>
      <input type="text" id="goalTitle" name="goalTitle" maxlength="60" value="${esc(b.goalTitle)}" placeholder="e.g. Save for a trip">
    </div>
    <div class="field">
      <label for="goalText">What should Finance Bro know?</label>
      <p class="hint" id="goalTextHint">Say what you want to cut back on. Finance Bro asks before you add matching items.</p>
      <textarea id="goalText" name="goalText" rows="4" aria-describedby="goalTextHint">${esc(b.goalText)}</textarea>
      <div id="matchPreview">${matchPreview(`${b.goalTitle} ${b.goalText}`)}</div>
    </div>
    <div class="field">
      <label for="amount">Budget amount</label>
      <div class="money-input"><span aria-hidden="true">$</span><input id="amount" name="amount" inputmode="numeric" autocomplete="off" value="${b.amount}" aria-describedby="amountError"></div>
      <p class="error" id="amountError" hidden>Enter a whole-dollar amount above 0.</p>
    </div>
    <fieldset class="field">
      <legend>Budget resets</legend>
      <div class="seg">
        ${["daily", "weekly", "monthly"]
          .map((c) => `<input type="radio" name="cadence" id="cad-${c}" value="${c}" ${c === b.cadence ? "checked" : ""}><label for="cad-${c}">${cap(c)}</label>`)
          .join("")}
      </div>
    </fieldset>
    <button class="btn primary full" type="submit">Save budget</button>
  </form>`;
}

function saveBudget(form) {
  const amount = Number(form.amount.value);
  const error = $("#amountError");
  if (!Number.isInteger(amount) || amount <= 0) {
    error.hidden = false;
    form.amount.focus();
    return;
  }
  state.budget = {
    goalTitle: form.goalTitle.value.trim() || DEFAULT_BUDGET.goalTitle,
    goalText: form.goalText.value.trim(),
    amount,
    cadence: form.cadence.value,
  };
  save();
  renderAll();
  toast("Budget saved");
}

function settingsPanel() {
  const s = state.settings;
  const row = (key, title, desc, disabled = false) => `
    <div class="toggle-row ${disabled ? "is-disabled" : ""}">
      <label for="set-${key}"><span class="toggle-title">${title}</span><span class="hint">${desc}</span></label>
      <input type="checkbox" role="switch" class="switch" id="set-${key}" data-setting="${key}" ${s[key] ? "checked" : ""} ${disabled ? "disabled" : ""}>
    </div>`;
  return `
    <p class="section-label">Interruptions</p>
    ${row("interruptShopping", "Interrupt while shopping", "Show your budget on product pages, and ask before you add items your goals mention.")}
    ${row("interruptCheckout", "Interrupt at checkout", "Ask before you place an order.")}
    <p class="section-label" style="margin-top:16px">Cool-off timers</p>
    ${row("cartTimer", "Pre-purchase cool-off", `Wait ${TIMER_SECONDS} seconds before Add to cart unlocks.`, !s.interruptShopping)}
    ${row("checkoutTimer", "Pre-checkout cool-off", `Wait ${TIMER_SECONDS} seconds before Place order unlocks.`, !s.interruptCheckout)}
    <div class="pop-foot">
      <span class="hint">Changes save automatically.</span>
      <button class="btn link" data-action="reset">Reset demo data</button>
    </div>`;
}

// ---------- shared rendering ----------

function renderBadge() {
  const unread = state.alerts.filter((a) => a.unread).length;
  const badge = $("#badge");
  badge.hidden = unread === 0;
  badge.textContent = unread;
  $("#extBtn").setAttribute("aria-label", unread ? `Finance Bro, ${unread} unread` : "Finance Bro");
}

function renderAll() {
  renderPage();
  renderBanner();
  renderBadge();
  renderPopup();
}

function toast(message) {
  const t = $("#toast");
  t.textContent = message;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 2600);
}

function resetDemo() {
  closeModal();
  state = freshState();
  seedCheckIn();
  save();
  renderAll();
  toast("Demo data reset");
}

// ---------- events ----------

document.addEventListener("click", (e) => {
  if (popupOpen && !e.target.closest("#popup") && !e.target.closest("#extBtn")) closePopup();

  const el = e.target.closest("[data-action]");
  if (!el || !state) return;
  const { action, id, view, tab, index } = el.dataset;

  switch (action) {
    case "open-product":
      go("product", { id });
      break;
    case "go":
      go(view);
      break;
    case "back":
      back();
      break;
    case "add-to-cart":
      onAddToCart(productById(id));
      break;
    case "remove-item":
      state.cart.splice(Number(index), 1);
      save();
      renderAll();
      break;
    case "place-order":
      onPlaceOrder();
      break;
    case "banner-leave":
      go("home");
      toast("Left the page. Nothing added.");
      break;
    case "banner-dismiss":
      state.view.bannerDismissed = true;
      save();
      renderBanner();
      break;
    case "toggle-popup":
      if (popupOpen) closePopup();
      else openPopup();
      break;
    case "popup-close":
      closePopup();
      $("#extBtn").focus();
      break;
    case "popup-tab":
      state.popupTab = tab;
      save();
      renderPopup();
      $(`[data-tab="${tab}"]`).focus();
      break;
    case "reset":
      resetDemo();
      break;
  }
});

document.addEventListener("change", (e) => {
  const key = e.target.dataset.setting;
  if (!key) return;
  state.settings[key] = e.target.checked;
  save();
  renderAll();
  $(`#set-${key}`).focus();
  toast("Settings saved");
});

document.addEventListener("input", (e) => {
  if (e.target.id === "amount") {
    e.target.value = e.target.value.replace(/\D/g, "").slice(0, 7);
    $("#amountError").hidden = true;
  }
  if (e.target.id === "goalTitle" || e.target.id === "goalText") {
    const f = e.target.form;
    $("#matchPreview").innerHTML = matchPreview(`${f.goalTitle.value} ${f.goalText.value}`);
  }
});

document.addEventListener("submit", (e) => {
  if (e.target.id !== "budgetForm") return;
  e.preventDefault();
  saveBudget(e.target);
});

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if ($("#modal-root").firstChild) {
    const dismiss = modalDismiss;
    closeModal();
    if (dismiss) dismiss();
    toast("Dismissed");
  } else if (popupOpen) {
    closePopup();
    $("#extBtn").focus();
  }
});

// ---------- startup ----------

async function loadMock() {
  const names = ["products", "purchases", "nudges"];
  const [products, purchases, nudges] = await Promise.all(
    names.map((n) =>
      fetch(`mock/${n}.json`).then((r) => {
        if (!r.ok) throw new Error(`mock/${n}.json: ${r.status}`);
        return r.json();
      }),
    ),
  );
  // The mock files use days_ago so the demo always looks current; turn that into real dates.
  return {
    products,
    purchases: purchases.map(({ days_ago, ...p }) => ({ ...p, purchased_on: iso(daysAgo(days_ago)) })),
    nudges: nudges.map(({ days_ago, ...n }) => ({ ...n, created_at: daysAgo(days_ago).toISOString() })),
  };
}

async function init() {
  try {
    mock = await loadMock();
  } catch (err) {
    $("#page").innerHTML = `<section class="panel"><h1>Couldn't load the mock data</h1>
      <p>Open this page through a local server instead of as a file, for example run <code>python3 -m http.server 8765</code> in the prototype folder.</p>
      <p class="hint">${esc(err.message)}</p></section>`;
    return;
  }
  state = loadSaved();
  if (!state) {
    state = freshState();
    seedCheckIn();
    save();
  }
  renderAll();
}

init();
