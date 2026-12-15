import { renderKpiReports } from './reports-ui.js';
import { deviceKey, getDevice, saveDevice, queueCashSale, pendingSales, hasPendingRegisterSales, markConflict, removeSale, exportCashRecovery, importCashRecovery, claimDevice, freezeOfflineRegister } from './offline-sales.js';

// Apply only an explicit saved preference; new visitors use the shared light theme.
try {
  const appearance = localStorage.getItem('v79-pos-theme');
  if (appearance === 'dark' || appearance === 'light') document.documentElement.dataset.theme = appearance;
} catch {}

const root = document.querySelector("#app");
const toastBox = document.querySelector("#toast");
const h = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const cash = (value) =>
  new Intl.NumberFormat("en-LC", { style: "currency", currency: "XCD" }).format(
    Number(value) || 0,
  );
const date = (value) =>
  value
    ? new Intl.DateTimeFormat("en-LC", { dateStyle: "medium" }).format(
        new Date(value),
      )
    : "—";
const round = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const key = () => crypto.randomUUID();
const tabs = [
  ["overview", "Overview", "▦"],
  ["register", "Register", "▣"],
  ["products", "Products", "◇"],
  ["inventory", "Inventory", "▤"],
  ["stock-control", "Stock Control", "⇄"],
  ["technician-stock", "Technician Inventory", "▤"],
  ["customers", "Customers", "♙"],
  ["sales", "Sales", "◴"],
  ["orders", "Orders", "▧"],
  ["purchasing", "Purchasing", "⌁"],
  ["replenishment", "Replenishment", "↗"],
  ["reports", "Reports", "▥"],
];
const state = {
  token: "",
  tenant: "",
  me: null,
  page: "overview",
  recordHint: null,
  recordSales: [],
  data: {},
  cart: [],
  reference: key(),
  lastRegisterClose: null,
  selectedRegister: "",
  selectedSale: "",
  selectedReturnLine: "",
  selectedCommerceOrder: "",
  selectedStockCount: "",
  selectedStockCountLine: "",
  selectedTransfer: "",
  transferSerials: [],
  transferLots: [],
  reportPeriod: "week",
  reportLocation: "",
  reportMetric: "netSales",
  reportError: "",
  search: "",
  demo: false,
  busy: false,
  loadErrors: {},
  offlineDevice: null,
  pendingOffline: [],
  offlineStorageAvailable: false,
};
let workspaceGeneration = 0;
function clearWorkspaceData() {
  workspaceGeneration++;
  state.token = ""; state.tenant = ""; state.me = null; state.demo = false;
  state.data = {}; state.loadErrors = {}; state.cart = []; state.reference = key();
  state.recordHint=null;state.recordSales=[];state.page="overview";state.search="";
  state.lastRegisterClose = null; state.selectedRegister = ""; state.offlineDevice = null;
  state.selectedSale="";state.selectedReturnLine="";state.selectedCommerceOrder="";state.selectedStockCount="";
  state.selectedStockCountLine="";state.selectedTransfer="";state.selectedOrder="";state.transferSerials=[];state.transferLots=[];
  state.reportPeriod="week";state.reportLocation="";state.reportMetric="netSales";state.reportError="";state.reportTrends=null;
  state.pendingOffline = []; state.offlineStorageAvailable = false; state.busy=false;
  document.querySelector("#dialog")?.remove();
}
function verifiedScope() {
  const generation=workspaceGeneration, tenant=state.tenant, user=state.me?.userId;
  return () => generation===workspaceGeneration && !state.demo && !!user && state.tenant===tenant && state.me?.userId===user;
}
let toastTimer;
function toast(message, error = false) {
  toastBox.textContent = message;
  toastBox.classList.toggle("error", error);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastBox.textContent = "";
    toastBox.classList.remove("error");
  }, 5500);
}
function can(permission) {
  return (
    state.demo ||
    !!state.me?.permissions?.some((p) => p === "*" || p === permission)
  );
}
function needs(permission) {
  return can(permission)
    ? ""
    : `<div class="empty">Your Hub role does not have access to this area.</div>`;
}
function demoData() {
  const now = new Date().toISOString();
  return {
    products: [
      {
        id: "p1",
        name: "Wireless Headphones",
        category: "Electronics",
        variants: [
          {
            id: "v1",
            name: "Standard",
            sku: "AUD-101",
            sellPrice: "149.00",
            taxRate: "0.125",
            trackStock: true,
          },
        ],
      },
      {
        id: "p2",
        name: "Coffee Beans",
        category: "Food & Drink",
        variants: [
          {
            id: "v2",
            name: "1 kg bag",
            sku: "CAF-220",
            sellPrice: "36.00",
            taxRate: "0",
            trackStock: true,
          },
        ],
      },
      {
        id: "p3",
        name: "Installation Service",
        category: "Services",
        variants: [
          {
            id: "v3",
            name: "Standard",
            sku: "SVC-101",
            sellPrice: "75.00",
            taxRate: "0.125",
            trackStock: false,
          },
        ],
      },
    ],
    locations: [
      { id: "loc1", name: "Main Store", code: "MAIN", type: "STORE" },
      { id: "loc2", name: "Warehouse", code: "WH", type: "WAREHOUSE" },
    ],
    registers: [
      {
        id: "reg1",
        name: "Front counter",
        locationId: "loc1",
        location: { name: "Main Store" },
        sessions: [{ id: "session1", status: "OPEN" }],
      },
    ],
    inventory: [
      {
        locationId: "loc1",
        location: { name: "Main Store" },
        productVariantId: "v1",
        productVariant: {
          sku: "AUD-101",
          name: "Standard",
          product: { name: "Wireless Headphones" },
        },
        onHand: "18",
        available: "18",
      },
      {
        locationId: "loc1",
        location: { name: "Main Store" },
        productVariantId: "v2",
        productVariant: {
          sku: "CAF-220",
          name: "1 kg bag",
          product: { name: "Coffee Beans" },
        },
        onHand: "7",
        available: "7",
      },
    ],
    customers: [
      {
        id: "c1",
        name: "Alicia Charles",
        email: "alicia@example.com",
        phone: "758-555-0102",
      },
    ],
    sales: [
      {
        id: "s1",
        number: "SALE-1024",
        total: "185.00",
        status: "COMPLETED",
        createdAt: now,
        customer: { name: "Alicia Charles" },
        payments: [{ method: "CASH" }],
      },
    ],
    suppliers: [
      {
        id: "sup1",
        name: "Island Wholesale",
        quotedLeadDays: 12,
        currency: "XCD",
      },
    ],
    purchaseOrders: [],
    transfers: [],
    stockCounts: [],
    recommendations: [
      {
        id: "r1",
        locationId: "loc1",
        productVariant: { product: { name: "Coffee Beans" }, sku: "CAF-220" },
        status: "ORDER_SOON",
        recommendedQty: "24",
        orderByAt: now,
        projectedStockoutAt: now,
        supplier: { name: "Island Wholesale" },
      },
    ],
    dashboard: {
      sales: { netRevenue: 185, orders: 1, averageSale: 185, grossProfit: 62 },
      inventory: { value: 2874, criticalReplenishmentItems: 1 },
      purchasing: { openPurchaseOrders: 0 },
      logistics: { delayedShipments: 0 },
    },
  };
}
async function api(path, options = {}) {
  if (state.demo)
    throw Error(
      "Demo mode is read-only. Connect a Hub account to save changes.",
    );
  const generation = workspaceGeneration;
  const response = await fetch(path, {
    ...options,
    headers: {
      ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}),
      ...(state.tenant ? { "x-v79-tenant-id": state.tenant } : {}),
      ...(state.me?.userId ? { "x-v79-expected-user": state.me.userId } : {}),
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {}),
    },
    cache: "no-store",
  });
  let body;
  try {
    body = await response.json();
  } catch {
    body = {};
  }
  if (generation !== workspaceGeneration) throw Error("Workspace changed. Request discarded.");
  if (!response.ok) {
    if (response.status === 401) {
      rememberRecordHint(null);
      clearWorkspaceData();
      renderUnauthenticated();
    }
    const error = Error(body.message || body.error || `Request failed (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return body;
}
function normalizeLoadedData(key, body) {
  if (key === "dashboard") {
    const report = body?.dashboard ?? body;
    if (!report || typeof report !== "object" || Array.isArray(report))
      throw Error("Dashboard response is invalid. Please refresh.");
    return report;
  }
  // The Team API returns an object with a members array, unlike list endpoints.
  // Preserve its shape for the stock-custody assignment and management views.
  if (key === "team") {
    if (!Array.isArray(body?.members))
      throw Error("Team response is invalid. Please refresh.");
    return { members: body.members };
  }
  const field = key === "stockCounts" ? "counts" : key;
  const rows = Array.isArray(body) ? body : (body?.[field] ?? body?.[key]);
  if (!Array.isArray(rows))
    throw Error(`${key} response is invalid. Please refresh.`);
  return rows;
}
function registerCloseReconciliation(register) {
  const result = state.lastRegisterClose;
  if (state.demo || !can("register.read") || !register || register.sessions?.[0] || !result ||
      result.status !== "CLOSED" || result.registerId !== register.id) return "";
  const fields = ["expectedCash", "closingCash", "cashVariance"];
  if (fields.some(key => result[key] === null || result[key] === undefined ||
      String(result[key]).trim() === "" || !Number.isFinite(Number(result[key]))))
    return '<div class="notice warn">Register closed. Reconciliation amounts are unavailable.</div>';
  return `<section class="card section" aria-label="Register reconciliation">
    <h2>Register reconciliation</h2>
    <div class="row"><span>Expected cash</span><strong>${cash(result.expectedCash)}</strong></div>
    <div class="row"><span>Counted cash</span><strong>${cash(result.closingCash)}</strong></div>
    <div class="row"><span>Variance</span><strong>${cash(result.cashVariance)}</strong></div>
    <p class="footnote">Variance is counted cash minus expected cash. These are the original close figures.</p>
    ${result.reconciliation && Number(result.reconciliation.lateOfflineSaleCount) > 0 ? `<div class="notice warn" role="status"><strong>${h(result.reconciliation.lateOfflineSaleCount)} offline sale(s) recorded after closure</strong><div>Current ledger expected cash: ${cash(result.reconciliation.currentExpectedCash)}</div><div>Current variance: ${cash(result.reconciliation.currentCashVariance)}</div><small>Review the cash reconciliation. Original close figures have not been overwritten.</small></div>` : ""}
  </section>`;
}
async function load() {
  if (state.demo) {
    state.lastRegisterClose = null;
    state.data = demoData();
    state.loadErrors = {};
    state.selectedRegister = "reg1";
    return;
  }
  const current = verifiedScope();
  if (!current()) return;
  const requests = [
    ["products", "/v1/products", "catalogue.read"],
    ["registers", "/v1/registers", "register.read"],
    ["inventory", "/v1/inventory", "inventory.read"],
    ["locations", "/v1/locations", "inventory.read"],
    ["team", "/v1/team", "team.read"],
    ["transfers", "/v1/transfers", "inventory.read"],
    ["stockCounts", "/v1/stock-counts", "inventory.read"],
    ["customers", "/v1/customers?limit=200", "customers.read"],
    ["sales", "/v1/sales?limit=50", "sales.read"],
    ["orders", "/v1/orders?limit=100", "orders.read"],
    ["suppliers", "/v1/suppliers", "procurement.read"],
    ["purchaseOrders", "/v1/purchase-orders", "procurement.read"],
    ["recommendations", "/v1/replenishment", "replenishment.read"],
    ["dashboard", "/v1/reports/dashboard", "reports.read"],
  ];
  const results = await Promise.allSettled(
    requests.map(async ([key, path, permission]) => [
      key,
      can(permission) ? normalizeLoadedData(key, await api(path)) : (key === "dashboard" ? {} : key === "team" ? { members: [] } : []),
    ]),
  );
  if (!current()) return;
  state.loadErrors = {};
  for (const [index, result] of results.entries()) {
    if (result.status === "fulfilled") {
      const [k, value] = result.value;
      state.data[k] = value;
    } else {
      state.loadErrors[requests[index][0]] = true;
      if (state.me) toast(result.reason.message, true);
    }
  }
  if (
    !state.selectedRegister ||
    !state.data.registers?.some((r) => r.id === state.selectedRegister)
  )
    state.selectedRegister = state.data.registers?.[0]?.id || "";
  try {
    const device = state.selectedRegister ? await getDevice(state.tenant, state.selectedRegister) : null;
    if (!current()) return;
    const pending = can("sales.create") ? await pendingSales(state.tenant, state.me.userId) : [];
    if (!current()) return;
    state.offlineDevice = device;
    state.pendingOffline = pending;
    state.offlineStorageAvailable = true;
  } catch {
    if (!current()) return;
    state.offlineDevice = null;
    state.offlineStorageAvailable = false;
    toast("Offline queue storage is unavailable on this browser.", true);
  }
  const hint=state.recordHint;
  if(hint?.type==="sale"&&can("sales.read")){
    try{
      const result=await api("/v1/sales?limit=1&recordId="+encodeURIComponent(hint.id));
      if(current()&&state.recordHint===hint)state.recordSales=normalizeLoadedData("sales",result).filter(row=>row.id===hint.id);
    }catch{if(current()&&state.recordHint===hint)state.recordSales=[];}
  }
  if (!current()) return;
  if (!can("register.read") || state.loadErrors.registers) state.lastRegisterClose = null;
  // Reopen an existing close receipt after refresh without creating a new sale
  // or closing another register session. Server authorization still applies.
  const register = currentRegister();
  if (can("register.read") && register && !register.sessions?.[0]) {
    const tenantId = state.tenant, userId = state.me?.userId;
    const sale = (state.data.sales || []).find(row =>
      row.registerId === register.id && row.registerSessionId);
    const sessionId = state.lastRegisterClose?.registerId === register.id
      ? state.lastRegisterClose.id : sale?.registerSessionId;
    if (sessionId && !state.loadErrors.registers) {
      try {
        const receipt = await api(`/v1/register-sessions/${encodeURIComponent(sessionId)}/reconciliation`);
        if (state.tenant === tenantId && state.me?.userId === userId && currentRegister()?.id === register.id &&
            receipt.session?.status === "CLOSED" && receipt.session.registerId === register.id)
          state.lastRegisterClose = { ...receipt.session, reconciliation: receipt.reconciliation };
      } catch (error) {
        if (state.tenant === tenantId && state.me?.userId === userId) {
          if (state.lastRegisterClose?.id === sessionId)
            state.lastRegisterClose = { ...state.lastRegisterClose, reconciliation: null };
          toast("Register reconciliation is unavailable. Please refresh.", true);
        }
      }
    }
  }
}
function reportQueryString() {
  const query = new URLSearchParams({ period: state.reportPeriod });
  if (state.reportLocation) query.set("locationId", state.reportLocation);
  return query.toString();
}
async function loadTrends() {
  if (state.demo || !can("reports.read")) return;
  state.reportError = "";
  state.data.trends = null;
  render();
  try {
    state.data.trends = await api("/v1/reports/trends?" + reportQueryString());
  } catch (error) {
    state.reportError = error.message;
    toast("Report could not be loaded: " + error.message, true);
  }
  render();
}
async function exportTrendsCsv() {
  if (state.demo) return toast("Connect through Hub to export real business data.", true);
  const response = await fetch("/v1/reports/trends.csv?" + reportQueryString(), {
    credentials: "same-origin", cache: "no-store",
    headers: {
      ...(state.token ? { Authorization: "Bearer " + state.token } : {}),
      ...(state.tenant ? { "x-v79-tenant-id": state.tenant } : {})
    }
  });
  if (!response.ok) {
    const details = await response.json().catch(() => ({}));
    throw Error(details.message || details.error || "CSV export failed (" + response.status + ")");
  }
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "v79-pos-kpis-" + state.reportPeriod + ".csv";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function field(name, label, type = "text", value = "", extra = "") {
  return `<div class="field"><label for="${h(name)}">${h(label)}</label><input id="${h(name)}" name="${h(name)}" type="${h(type)}" value="${h(value)}" ${extra}></div>`;
}
function select(name, label, options, blank = "Select…") {
  return `<div class="field"><label for="${h(name)}">${h(label)}</label><select id="${h(name)}" name="${h(name)}" ${name === "customerId" ? "" : "required"}><option value="">${h(blank)}</option>${options.map(([value, text]) => `<option value="${h(value)}">${h(text)}</option>`).join("")}</select></div>`;
}
function header(title, description, action = "") {
  return `<div class="pagehead"><div><div class="eyebrow">VISION79 POS / ${h(tabs.find(([id]) => id === state.page)?.[1] || "Workspace")}</div><h1>${h(title)}</h1><p>${h(description)}</p></div>${action}</div>`;
}
function badge(text) {
  let kind = /STOCKED|RISK|FAILED|CANCELLED/.test(text)
    ? "bad"
    : /SOON|PENDING|DRAFT|CLOSED|LOW/.test(text)
      ? "warn"
      : "";
  return `<span class="pill ${kind}">${h(text.replaceAll("_", " "))}</span>`;
}
function empty(text) {
  return `<div class="empty">${h(text)}</div>`;
}
function table(headers, rows) {
  const labelledRows = rows.map(row => {
    let column = 0;
    return row.replace(/<td(?=[\s>])/g, () => `<td data-label="${h(headers[column++] || "Details")}"`);
  });
  return `<div class="table-wrap" tabindex="0" role="region" aria-label="Records"><table class="table"><thead><tr>${headers.map((x) => `<th>${h(x)}</th>`).join("")}</tr></thead><tbody>${labelledRows.join("")}</tbody></table></div>`;
}
function renderConnecting(message) {
  root.innerHTML = `<main id="main" class="pos-connecting" role="status" aria-live="polite" aria-busy="true">
    <div class="pos-connecting-card">
      <div class="pos-connecting-brand"><img class="pos-connecting-icon" src="/brand/icon-64.png" alt="" width="42" height="42"><strong>Vision79 POS</strong></div>
      <div class="pos-connecting-spinner" aria-hidden="true"></div>
      <h1>Connecting your workspace</h1>
      <p>${h(message)}</p>
    </div>
  </main>`;
}

const hubLaunchSessionKey = "v79-pos-hub-launched";

// Presentation hint only; never used to grant access.
function markHubLaunch() {
  try { sessionStorage.setItem(hubLaunchSessionKey, "1"); } catch {}
  try {
    const previous = history.state && typeof history.state === "object" ? history.state : {};
    history.replaceState({ ...previous, v79PosHubLaunched: true }, "");
  } catch {}
}
function wasLaunchedFromHub() {
  try { if (sessionStorage.getItem(hubLaunchSessionKey) === "1") return true; } catch {}
  return history.state?.v79PosHubLaunched === true;
}
function renderHubReconnect() {
  root.innerHTML = '<main id="main" class="pos-connecting" role="alert">' +
    '<div class="pos-connecting-card">' +
      '<div class="pos-connecting-brand"><img class="pos-connecting-icon" src="/brand/icon-64.png" alt="" width="42" height="42"><strong>Vision79 POS</strong></div>' +
      '<h1>Reconnect through V79 Hub</h1>' +
      '<p>We could not confirm your POS session. Return to your Hub workspace and launch POS again.</p>' +
      '<a class="btn primary" href="https://hub.v79sl.com/">Return to V79 Hub</a>' +
    '</div></main>';
}
function renderUnauthenticated() {
  if (wasLaunchedFromHub() || window.opener) return renderHubReconnect();
  return renderLogin();
}

function renderLogin() {
  root.innerHTML = `<div class="login"><div class="login-art"><div class="logo-large"><img class="pos-wordmark" src="/brand/header-dark.png" width="240" height="64" alt="Vision79 POS" decoding="async"></div><div class="login-copy"><div class="eyebrow">From Idea to Advantage.</div><h1>Run sales, stock and replenishment from one commerce workspace.</h1><p>Serve customers quickly, protect inventory availability and act on reorder signals before stock runs out.</p><div class="login-points"><span>Sales & checkout</span><span>Inventory intelligence</span><span>Purchasing & lead times</span></div></div><div class="footnote">V79 Digital · Commerce Workspace</div></div><main id="main" class="login-panel"><div class="card login-card"><span class="pill">HUB MANAGED ACCESS</span><h2>Open V79 Digital POS</h2><p class="muted">POS is launched securely from your V79 Digital Hub workspace.</p><a class="btn primary" href="https://hub.v79sl.com/">Back to V79 Digital Hub →</a><button class="btn" data-action="demo">Explore demo workspace</button><div class="notice" style="margin-top:14px">Use the Hub to launch your assigned business workspace. Demo mode uses sample data and never saves sales.</div><details class="integration-tools"><summary>Authorised integration tools</summary><p class="footnote">For authorised Hub integration testing only. Short-lived access tokens remain in this browser tab and clear on refresh.</p><form id="connect-form">${field("token", "POS access token", "password", "", 'required autocomplete="off"')}${field("tenant", "Hub organisation ID", "text", "", 'required autocomplete="off"')}<button class="btn dark" type="submit">Connect workspace</button></form></details></div></main></div>`;
}
// Navigation is a presentation convenience; API permissions remain authoritative.
const pagePermissions = {
  overview: "reports.read", register: "sales.create", products: "catalogue.read",
  inventory: "inventory.read", "stock-control": "inventory.read", "technician-stock": "inventory.read", customers: "customers.read",
  sales: "sales.read", orders: "orders.read", purchasing: "procurement.read", replenishment: "replenishment.read",
  reports: "reports.read",
};
function visibleTabs() {
  return tabs.filter(([id]) => can(pagePermissions[id]) &&
    (id !== "technician-stock" ||
      ["OWNER", "ADMIN", "MANAGER"].includes(state.me?.roleKey)));
}
function navButton([id, label, icon]) {
  return `<button data-page="${id}" class="${state.page === id ? "active" : ""}" aria-current="${state.page === id ? "page" : "false"}"><span class="nav-icon" aria-hidden="true">${icon}</span><span>${label}</span></button>`;
}
function loadNotice() {
  const errors = Object.keys(state.loadErrors || {});
  if (!errors.length) return "";
  return `<div class="notice warn data-warning" role="status"><div><strong>Some workspace data could not be refreshed.</strong><br>Unavailable sections: ${errors.map(h).join(", ")}. Previously loaded rows may be out of date.</div><button class="btn" data-action="refresh">Retry loading</button></div>`;
}
function pageContent() {
  const dependencies = {
    register: ["products", "registers", "inventory"], products: ["products"],
    inventory: ["inventory"], "stock-control": ["transfers", "stockCounts", "locations"],
    "technician-stock": ["team", "inventory", "locations", "transfers"],
    customers: ["customers"], sales: ["sales"], orders: ["orders"],
    purchasing: ["suppliers", "purchaseOrders"], replenishment: ["recommendations"],
  };
  const usableOfflineRegister = state.page === "register" && state.offlineDevice?.snapshot &&
    new Date(state.offlineDevice.snapshot.expiresAt).getTime() > Date.now() &&
    Array.isArray(state.data.products) && Array.isArray(state.data.registers) &&
    Array.isArray(state.data.inventory);
  if (!usableOfflineRegister && (dependencies[state.page] || []).some(key => state.loadErrors?.[key])) {
    const label = tabs.find(([id]) => id === state.page)?.[1] || "Workspace";
    return header(label, "This section could not be refreshed.") +
      '<section class="card section"><h2>Data unavailable</h2><p class="muted">Refresh this section before continuing. Previously loaded data may be out of date.</p><button class="btn primary" data-action="refresh">Retry this section</button></section>';
  }
  return pages[state.page]();
}
function recoveryNotice() {
  if (state.demo || !state.me || !can("sales.create")) return "";
  const count = state.pendingOffline.length;
  return `<details class="notice" ${count || !state.offlineStorageAvailable ? "open" : ""}><summary><strong>Offline cash recovery</strong> · ${state.offlineStorageAvailable ? h(count) + " pending sale(s)" : "Queue status unavailable"}</summary>
    <p>Recover pending sales after a verified online sign-in, even if register data is unavailable. Never clear browser storage until reconciliation. Back up the encrypted queue before changing devices.</p>
    <div class="actions"><button class="btn" data-action="sync-offline" ${count && state.offlineStorageAvailable && !state.busy ? "" : "disabled"}>Sync pending sales</button><button class="btn" data-action="backup-offline" ${count && state.offlineStorageAvailable && !state.busy ? "" : "disabled"}>Export encrypted recovery</button><button class="btn" data-action="restore-offline" ${state.offlineStorageAvailable && !state.busy ? "" : "disabled"}>Restore encrypted recovery</button></div>
    ${state.pendingOffline.filter(row => row.conflict).map(row => `<p role="alert">Sale ${h(row.clientReference)} needs review: ${h(row.conflict)}</p>`).join("")}
    <small>Keep the recovery passphrase separate from the file. Import does not charge a payment, overwrite existing pending sales or authorise a sale. The server checks every replay.</small></details>`;
}
function render() {
  if (!state.me && !state.demo) return renderUnauthenticated();
  if (!state.demo && state.me?.roleKey === "TECHNICIAN") { window.location.replace("/technician"); return; }
  const allowed = visibleTabs();
  if (!allowed.some(([id]) => id === state.page)) state.page = allowed[0]?.[0] || "overview";
  const label = tabs.find(([id]) => id === state.page)?.[1] || "Workspace";
  document.title = `${label} | Vision79 POS`;
  const title = state.demo ? "Sample business" : state.me?.roleKey || "Business workspace";
  const nav = [["Sell & serve", ["overview", "register", "sales", "orders", "customers"]], ["Stock & supply", ["products", "inventory", "technician-stock", "stock-control", "purchasing", "replenishment"]], ["Reporting", ["reports"]]]
    .map(([group, ids]) => {
      const rows = allowed.filter(([id]) => ids.includes(id));
      return rows.length ? `<div class="nav-group"><div class="nav-label">${group}</div>${rows.map(navButton).join("")}</div>` : "";
    }).join("");
  root.innerHTML = `<div class="shell"><aside class="sidebar"><div class="brand"><img src="/brand/icon-64.png" width="44" height="44" alt=""><span>Vision79 <b>POS</b><small>COMMERCE WORKSPACE</small></span></div><nav class="nav" aria-label="Main navigation">${nav}</nav><div class="sidebar-foot"><strong>${state.demo ? "Demo workspace" : "Hub workspace"}</strong><span>${state.demo ? "Sample data · no changes saved" : `Role: ${h(title)}`}</span></div><a class="hub-link" href="https://hub.v79sl.com/">← Back to Vision79 Hub</a><div class="sidebar-tagline">From Idea to Advantage.</div></aside><div class="work"><header class="topbar"><div><div class="top-eyebrow">Vision79 / Point of sale</div><strong>${h(label)}</strong><div class="meta">${state.demo ? "Demo · sample data" : h(title)}</div></div><div class="top-actions"><button class="btn compact" data-action="theme" aria-label="${document.documentElement.dataset.theme === "dark" ? "Switch to light appearance" : "Switch to dark appearance"}">${document.documentElement.dataset.theme === "dark" ? "Light mode" : "Dark mode"}</button><button class="btn compact" data-action="refresh">Refresh</button><button class="btn compact" data-action="signout">${state.demo ? "Exit demo" : "Sign out"}</button></div></header><main class="content" id="main" tabindex="-1">${state.demo ? '<div class="notice demo-notice">Demo workspace · sample data · sales and changes are never saved.</div>' : ""}${loadNotice()}${recoveryNotice()}${pageContent()}</main><footer class="workspace-footer">Vision79 POS <span>Currency: XCD (EC$) · Powered by Vision79 Digital</span></footer></div></div>`;
  // Keep the current section visible in the horizontal mobile navigation.
  // Scroll only the navigation region; never move the checkout/document viewport.
  const navigation = document.querySelector(".nav");
  if (navigation?.scrollWidth > navigation?.clientWidth) {
    const active = navigation.querySelector('[aria-current="page"]');
    if (active) {
      const item = active.getBoundingClientRect(), region = navigation.getBoundingClientRect();
      if (item.left < region.left) navigation.scrollLeft -= region.left - item.left;
      else if (item.right > region.right) navigation.scrollLeft += item.right - region.right;
    }
  }
}
const metric = (label, value, note, tone = "") =>
  `<div class="card metric ${h(tone)}"><div class="metric-top"><div class="label">${h(label)}</div></div><strong>${h(value)}</strong><small>${h(note)}</small></div>`;
function reportValue(value, money = false) {
  if (value === null || value === undefined || String(value).trim() === "" || !Number.isFinite(Number(value))) return "Unavailable";
  return money ? cash(value) : h(value);
}
function overview() {
  if (!can("reports.read")) return header("Overview", "Your business at a glance") + needs("reports.read");
  const failed = state.loadErrors?.dashboard;
  const d = failed ? {} : state.data.dashboard || {}, s = d.sales || {}, i = d.inventory || {}, p = d.purchasing || {};
  const salesUnavailable = state.loadErrors?.sales || !Array.isArray(state.data.sales);
  const action = can("sales.create") ? '<button class="btn primary" data-page="register">+ New sale</button>' : "";
  return header("Your business, at a glance", "Sales, stock and supply in one connected workspace.", action) +
    `<div class="grid metric-grid">${metric("Net revenue · 30 days", reportValue(s.netRevenue, true), "After refunds", "revenue")}${metric("Completed sales", reportValue(s.orders), "Last 30 days", "orders")}${metric("Average sale", reportValue(s.averageSale, true), "Per completed sale", "average")}${metric("Gross profit", reportValue(s.grossProfit, true), "Before operating expenses", "profit")}</div>
    <div class="ops-banner"><div><span class="ops-kicker">Stock & supply</span><strong>${reportValue(i.criticalReplenishmentItems) === "Unavailable" ? "Stock signals unavailable" : Number(i.criticalReplenishmentItems) > 0 ? `${h(i.criticalReplenishmentItems)} item(s) need replenishment attention` : "No critical replenishment signals"}</strong><small>Based on demand, lead time and safety stock policy.</small></div>${can("replenishment.read") ? '<button class="btn" data-page="replenishment">Review stock signals →</button>' : ""}</div>
    <div class="split"><section class="card section"><div class="row"><div><h2>Recent sales</h2><p class="section-note">Latest recorded transactions</p></div>${can("sales.read") ? '<button class="btn compact" data-page="sales">View all</button>' : ""}</div>${!can("sales.read") ? empty("Your role does not include sales history.") : salesUnavailable ? empty("Sales history is unavailable. Use Retry loading above.") : state.data.sales.length ? table(["Sale", "Customer", "Date", "Total"], state.data.sales.slice(0, 5).map(x => `<tr><td><strong>${h(x.number)}</strong></td><td>${h(x.customer?.name || "Walk-in")}</td><td>${h(date(x.createdAt))}</td><td><strong>${cash(x.total)}</strong></td></tr>`)) : empty("No sales recorded yet. Open a register to begin.")}</section>
    <section class="card section operations-card"><h2>Operations snapshot</h2><p class="section-note">Stock and inbound supply</p><div class="ops-stat"><span>Inventory value</span><strong>${reportValue(i.value, true)}</strong></div><div class="ops-stat"><span>Open purchase orders</span><strong>${reportValue(p.openPurchaseOrders)}</strong></div><div class="ops-stat"><span>Delayed shipments</span><strong>${reportValue(d.logistics?.delayedShipments)}</strong></div>${can("procurement.read") ? '<button class="btn wide" data-page="purchasing">Open purchasing →</button>' : ""}</section></div>`;
}
function variants() {
  return (state.data.products || []).flatMap((p) =>
    (p.variants || []).map((v) => ({ ...v, product: p })),
  );
}
function currentRegister() {
  return (state.data.registers || []).find(
    (r) => r.id === state.selectedRegister,
  );
}
function balance(id, location) {
  return (state.data.inventory || []).find(
    (b) => b.productVariantId === id && b.locationId === location,
  );
}
function totals() {
  const lines = state.cart.map((item) => {
    const v = variants().find((x) => x.id === item.id);
    const gross = round(Number(v?.sellPrice || 0) * item.quantity);
    const tax = round(gross * Number(v?.taxRate || 0));
    return { gross, tax, total: round(gross + tax) };
  });
  return {
    subtotal: round(lines.reduce((a, x) => a + x.gross, 0)),
    tax: round(lines.reduce((a, x) => a + x.tax, 0)),
    total: round(lines.reduce((a, x) => a + x.total, 0)),
  };
}
async function prepareOfflineCash(allocations = []) {
  if (state.demo || !state.me || !can("sales.create")) throw Error("Connect an authorised POS workspace.");
  if (state.busy) return;
  const register = currentRegister();
  if (!register?.sessions?.[0]) throw Error("Open the register before preparing offline sales.");
  const tenantId = state.tenant, userId = state.me.userId, sessionId = register.sessions[0].id;
  const current=verifiedScope();
  const sameRegister = () => current() && state.tenant === tenantId && state.me?.userId === userId &&
    can("sales.create") && currentRegister()?.id === register.id &&
    currentRegister()?.sessions?.[0]?.id === sessionId;
  state.busy = true;
  try {
    let record = await getDevice(tenantId, register.id);
    if (!sameRegister()) return;
    if (!record) {
      if (!can("devices.manage")) throw Error("An administrator must register this browser for offline sales first.");
      record = await claimDevice(tenantId, register.id);
    }
    if (!sameRegister()) return;
    if (!record.registered && !record.snapshot) {
      if (!can("devices.manage")) throw Error("An administrator must register this browser for offline sales first.");
      await api("/v1/devices", { method: "POST", body: JSON.stringify({
        name: "POS browser " + register.name, deviceKey: record.deviceKey,
        locationId: register.locationId, registerId: register.id
      }) });
      record = await saveDevice({...record,registered:true});
    }
    if (!sameRegister()) return;
    const snapshot = await api("/v1/sync/bootstrap", {
      method: "POST", body: JSON.stringify({ deviceKey: record.deviceKey, allocations })
    });
    if (snapshot.device.locationId !== register.locationId || snapshot.device.registerId !== register.id || snapshot.registerSessionId !== sessionId)
      throw Error("Registered offline device does not match this register session.");
    record = await saveDevice({...record,registered:true,snapshot});
    if (!sameRegister()) return;
    state.offlineDevice = record;
    await load();
    if(!sameRegister())return;
    toast(record.frozen ? "Offline queue frozen; finish reconciliation before preparing again." : snapshot.existingAllocation ? "Existing device allocation recovered; no additional stock reserved." : "Offline catalogue and stock allocation prepared");
  } finally {
    if(current())state.busy=false;
    if (sameRegister()) render();
  }
}
function offlineAvailableFor(id) {
  const d=state.offlineDevice, snapshot=d?.snapshot;
  return !d?.frozen && snapshot?.registerSessionId===currentRegister()?.sessions?.[0]?.id &&
    d?.key===deviceKey(state.tenant,state.selectedRegister) && Date.parse(snapshot?.expiresAt)>Date.now()
    ? Number(d.remainingStockUnits?.[id]||0)/10000 : 0;
}
function offlineEstimate() {
  const snapshot = state.offlineDevice?.snapshot;
  if (!snapshot || state.offlineDevice.frozen || snapshot.registerSessionId!==currentRegister()?.sessions?.[0]?.id || !/^[a-f0-9]{64}$/.test(snapshot.catalogueProof || "") || state.offlineDevice.key !== deviceKey(state.tenant, state.selectedRegister) ||
      !(new Date(snapshot.expiresAt).getTime() > Date.now()))
    throw Error("Offline catalogue expired. Reconnect and prepare it again.");
  const lines = state.cart.map(item => {
    const product = snapshot.products.find(row => row.productVariantId === item.id);
    if (!product) throw Error("A cart item is missing from the offline catalogue.");
    if (product.productType === "SERIALIZED" || product.productType === "LOT_TRACKED" || product.requiresExpiry)
      throw Error("Tracked serial and lot items require online checkout.");
    const units=Math.round(item.quantity*10000);
    if(!Number.isSafeInteger(units)||units<=0||Math.abs(item.quantity-units/10000)>1e-8)
      throw Error("Offline quantity must be positive with no more than four decimal places.");
    if(product.trackStock && units>(state.offlineDevice.remainingStockUnits?.[item.id]||0))
      throw Error("Not enough stock allocated to this offline device. Do not accept additional cash.");
    const taxable = Number(product.sellPrice) * item.quantity;
    const tax = taxable * Math.max(0, Number(product.taxRate));
    if (!Number.isFinite(taxable + tax) || taxable < 0 || item.quantity <= 0)
      throw Error("Invalid offline catalogue price or quantity.");
    return { productVariantId: item.id, quantity: item.quantity, discount: 0,
      lineTotal: round(taxable + tax) };
  });
  return { lines, total: round(lines.reduce((sum, line) => sum + line.lineTotal, 0)) };
}
async function saveOfflineCash(paid) {
  const register = currentRegister(), device = state.offlineDevice?.snapshot;
  if (state.demo || !state.me || !can("sales.create") || !register?.sessions?.[0])
    throw Error("An authorised open register is required.");
  if (device?.device?.locationId !== register.locationId || device?.device?.registerId !== register.id)
    throw Error("Offline device is not assigned to this register.");
  const estimate = offlineEstimate();
  if (!estimate.lines.length || !Number.isFinite(paid) || paid<=0 || round(paid)!==paid ||
      !Number.isSafeInteger(Math.round(paid*100)) || paid < estimate.total)
    throw Error("Enter a positive cash amount to two decimal places covering the offline total.");
  const occurredAt = new Date().toISOString();
  const body = {
    locationId: register.locationId, registerId: register.id,
    registerSessionId: register.sessions[0].id, deviceId: device.device.id,
    clientReference: state.reference, offline: true, catalogRevision: device.revision, catalogueProof: device.catalogueProof,
    occurredAt, lines: estimate.lines.map(({ lineTotal, ...line }) => line),
    payments: [{ method: "CASH", amount: paid }]
  };
  const tenantId = state.tenant, userId = state.me.userId;
  const sameWorkspace=verifiedScope();
  const updatedDevice=await queueCashSale({ tenantId, userId, clientReference: body.clientReference, occurredAt, body });
  if (!sameWorkspace()) return;
  if(currentRegister()?.id===body.registerId)state.offlineDevice=updatedDevice;
  // Queue persistence is the success boundary, even if a subsequent list refresh fails.
  if (state.reference === body.clientReference) {
    state.cart = [];
    state.reference = key();
  }
  try {
    const pending = await pendingSales(tenantId, userId);
    if (sameWorkspace()) state.pendingOffline = pending;
  } catch {
    if (sameWorkspace()) toast("Cash sale saved; queue display unavailable. Reconcile before closing.", true);
    return;
  }
  if (sameWorkspace()) toast("Cash sale saved locally. Sync pending sales after reconnecting.");
}
async function syncOfflineCash() {
  if (state.demo || !state.me || !can("sales.create")) throw Error("Reconnect to your authorised POS workspace.");
  if (state.busy) return;
  const tenantId = state.tenant, userId = state.me.userId;
  const current=verifiedScope();
  const sameWorkspace = () => current() && can("sales.create");
  state.busy = true;
  try {
    const rows = await pendingSales(tenantId, userId);
    let synced = 0;
    for (const row of rows) {
      if (!sameWorkspace()) return;
      if (row.conflict) continue;
      try {
        const receipt = await api("/v1/sales", { method: "POST", body: JSON.stringify(row.body) });
        if (receipt.clientReference !== row.clientReference || receipt.tenantId !== tenantId ||
            receipt.registerId !== row.body.registerId || receipt.registerSessionId !== row.body.registerSessionId ||
            receipt.deviceId !== row.body.deviceId || receipt.offline !== true || !receipt.id)
          throw Object.assign(Error("Sync acknowledgement did not match the queued sale."), { status: 409 });
        await removeSale(row);
        synced++;
      } catch (error) {
        // A server rejection needs an operator decision; a network failure remains retryable.
        if ([400, 409, 422].includes(error.status))
          await markConflict(row, error.message);
        break;
      }
    }
    const pending = await pendingSales(tenantId, userId);
    if (!sameWorkspace()) return;
    state.pendingOffline = pending;
    if (synced) await load();
    if (!sameWorkspace()) return;
    toast(`${synced} sale(s) synced; ${pending.length} pending`,
      pending.some(row => row.conflict));
  } finally {
    if(current())state.busy=false;
    if (sameWorkspace()) render();
  }
}
async function reconcileOfflineRegister() {
  if(state.demo||!state.me||!can("sales.create")||state.busy) return;
  const current=verifiedScope(), tenantId=state.tenant, register=currentRegister(), snapshot=state.offlineDevice?.snapshot;
  if(!register||!snapshot||snapshot.registerSessionId!==register.sessions?.[0]?.id)
    throw Error("Prepare or recover the issued device snapshot before reconciliation.");
  state.busy=true;
  try {
    const record=await freezeOfflineRegister(tenantId,register.id,snapshot.registerSessionId,snapshot.revision);
    if(!current())return;
    if(currentRegister()?.id===register.id)state.offlineDevice=record;
    const receipt=await api("/v1/sync/reconcile-register",{method:"POST",body:JSON.stringify({
      deviceKey:record.deviceKey,catalogRevision:snapshot.revision,registerSessionId:snapshot.registerSessionId,
      catalogueProof:snapshot.catalogueProof,queueFrozenAndEmpty:true
    })});
    if(receipt.ok!==true||receipt.state!=="reconciled"||receipt.deviceId!==snapshot.device.id||
      receipt.registerSessionId!==snapshot.registerSessionId||receipt.catalogRevision!==snapshot.revision)
      throw Error("Reconciliation acknowledgement not verified. Queue remains frozen; retry.");
    if(current()) {
      await load();
      if(current())toast("Offline device reconciled. Other issued devices must also reconcile before register close.");
    }
  } finally {if(current()){state.busy=false;render();}}
}
function register() {
  if (!can("sales.create"))
    return header("Register", "Checkout and tender") + needs("sales.create");
  const r = currentRegister(),
    open = r?.sessions?.[0],
    matching = variants().filter((v) =>
      (v.product.name + " " + v.name + " " + v.sku + " " + (v.barcode || ""))
        .toLowerCase()
        .includes(state.search.toLowerCase()),
    );
  const t = totals();
  return (
    header(
      "Point of sale",
      "Fast checkout with clear totals and register controls",
      `<div class="actions"><select id="register-select" class="btn" aria-label="Register">${(state.data.registers || []).map((x) => `<option value="${h(x.id)}" ${x.id === state.selectedRegister ? "selected" : ""}>${h(x.location?.name)} · ${h(x.name)}</option>`).join("")}</select><button class="btn" data-action="${open ? "close-register" : "open-register"}" ${r ? "" : "disabled"}>${open ? "Close register" : "Open register"}</button></div>`,
    ) +
    (!r
      ? empty(
          "No register is assigned. Connect a POS workspace in Hub to create your first location and register.",
        )
      : !open
        ? `<div class="notice warn">Register is closed. Open it before taking payments.</div>`
        : `<div class="notice">${h(r.name)} is open · sales are recorded at ${h(r.location?.name)}</div>`) +
    (open && Number.isSafeInteger(open._count?.offlineRegisterLeases) && open._count.offlineRegisterLeases > 0
      ? `<div class="notice warn" role="status"><strong>${h(open._count.offlineRegisterLeases)} offline device obligation(s) remain.</strong> Each issued device must sync its cash sales and reconcile before this register can close. A lost device requires manual recovery; expiry alone does not prove an empty queue.</div>` : "") +
    registerCloseReconciliation(r) +
    (!state.demo&&state.me?.lostDeviceRecoveryEnabled&&can("devices.manage")?'<div class="notice"><a href="/recovery-manager" target="_blank" rel="noopener">Independent lost-device recovery</a></div>':"") +
    (!state.demo && r ? `<div class="notice"><strong>Offline cash</strong> · ${state.offlineDevice?.snapshot && !state.offlineDevice.frozen && state.offlineDevice.snapshot.registerSessionId===currentRegister()?.sessions?.[0]?.id && new Date(state.offlineDevice.snapshot.expiresAt).getTime() > Date.now() ? "Catalogue ready until " + h(new Date(state.offlineDevice.snapshot.expiresAt).toLocaleString("en-LC")) : "Prepare a catalogue while online"} · ${h(state.pendingOffline.length)} sale(s) pending sync.<div class="actions"><button class="btn" data-action="prepare-offline" ${open ? "" : "disabled"}>Prepare offline cash</button><button class="btn" data-action="reconcile-offline" ${open && state.offlineDevice?.snapshot ? "" : "disabled"}>Reconcile this offline device</button><button class="btn" data-action="sync-offline" ${state.pendingOffline.length ? "" : "disabled"}>Sync pending sales</button></div>${state.pendingOffline.filter(row => row.conflict).map(row => `<p role="alert">Sale ${h(row.clientReference)} needs review: ${h(row.conflict)}</p>`).join("")}<small>${state.me?.coldRestartEnabled ? '<a href="/cold/" target="_blank" rel="noopener">Open encrypted cold-restart register</a> · ' : ''}Only cash received can be queued. Keep this tab open during an outage; pending sales are stored in this browser until accepted by the server. Do not clear site data before reconciliation.</small></div>` : "") +
    `<div class="register-layout"><section class="card"><div class="row"><h2>Catalogue</h2><span class="muted">${matching.length} items</span></div><input class="search" id="product-search" type="search" placeholder="Search name, SKU or barcode" aria-label="Search products" value="${h(state.search)}"><div class="product-grid">${
      matching
        .map((v) => {
          const stock = balance(v.id, r?.locationId),
            available = Number(stock?.available || 0),
            offlineAvailable=offlineAvailableFor(v.id),
            blocked = v.trackStock && available <= 0 && offlineAvailable <= 0;
          return `<button class="product" data-add="${h(v.id)}" ${blocked ? "disabled" : ""}><div><small>${h(v.sku)}</small><br><strong>${h(v.product.name)}</strong><br><small>${h(v.name)}</small></div><div class="row"><b>${cash(v.sellPrice)}</b><small> ${v.trackStock ? (blocked ? "Out of stock" : `${h(available)} shared available${offlineAvailable>0?" · "+h(offlineAvailable)+" offline reserved":""}`) : "Service"}</small></div></button>`;
        })
        .join("") || empty("No matching items. Add a product to begin.")
    }</div></section><aside class="card section cart"><div class="row"><h2>Current sale</h2><button class="btn" data-action="clear-cart" ${state.cart.length ? "" : "disabled"}>Clear</button></div>${
      state.cart.length
        ? state.cart
            .map((item) => {
              const v = variants().find((x) => x.id === item.id);
              return `<div class="row"><div><strong>${h(v?.product.name || "Item")}</strong><small class="muted" style="display:block">${h(v?.name)} · ${cash(v?.sellPrice)}</small></div><div class="row"><button class="btn" data-qty="${h(item.id)}:-1" aria-label="Remove one">−</button><strong>${h(item.quantity)}</strong><button class="btn" data-qty="${h(item.id)}:1" aria-label="Add one">+</button></div></div>`;
            })
            .join("")
        : empty("Tap a product to add it to this sale.")
    }<hr class="divider"><div class="row"><span>Subtotal</span><strong>${cash(t.subtotal)}</strong></div><div class="row"><span>Estimated tax</span><strong>${cash(t.tax)}</strong></div><hr class="divider"><div class="row total"><span>Total</span><span>${cash(t.total)}</span></div><p class="footnote">Final pricing and tax are calculated by the server at checkout.</p><button class="btn primary" data-action="checkout" style="width:100%" ${!state.cart.length || !open || state.busy ? "disabled" : ""}>Charge ${cash(t.total)} →</button>${!state.demo && state.offlineDevice?.snapshot && !state.offlineDevice.frozen && state.offlineDevice.snapshot.registerSessionId===currentRegister()?.sessions?.[0]?.id && new Date(state.offlineDevice.snapshot.expiresAt).getTime() > Date.now() ? `<button class="btn" data-action="offline-checkout" style="width:100%" ${!state.cart.length || !open || state.busy ? "disabled" : ""}>Save cash sale offline</button>` : ""}</aside></div>`
  );
}
function products() {
  if (!can("catalogue.read"))
    return header("Products", "Your catalogue") + needs("catalogue.read");
  const focused=state.recordHint?.type==="product";
  const rows = variants().filter(v=>!focused||v.id===state.recordHint.id).map(
    (v) =>
      `<tr><td><strong>${h(v.product.name)}</strong><small>${h(v.name)}</small></td><td>${h(v.sku)}</td><td>${h(v.product.category || "—")}</td><td>${cash(v.sellPrice)}</td><td>${v.trackStock ? "Tracked" : "Service"}</td></tr>`,
  );
  return (
    header(
      "Product catalogue",
      "Products, variants and selling prices",
      can("catalogue.write")
        ? `<button class="btn primary" data-modal="product">+ Add product</button>`
        : "",
    ) +
    (focused?'<div class="notice">Selected catalogue record. '+(rows.length?'<a class="btn compact" href="'+h(location.pathname+location.search+location.hash)+'" target="_blank" rel="noopener noreferrer">Open record in new tab</a> ':"")+'<button class="btn compact" data-page="products">Show all products</button></div>':"")+
    `<section class="card section">${rows.length ? table(["Product", "SKU", "Category", "Price", "Stock"], rows) : empty(focused?"Requested product is unavailable.":"No products yet. Add your first product to start selling.")}</section>`
  );
}
function inventory() {
  if (!can("inventory.read"))
    return header("Inventory", "Stock levels") + needs("inventory.read");
  const rows = (state.data.inventory || []).map(
    (x) =>
      `<tr><td><strong>${h(x.productVariant?.product?.name)}</strong><small>${h(x.productVariant?.sku)}</small></td><td>${h(x.location?.name)}</td><td>${h(x.onHand)}</td><td>${h(x.available)}</td><td>${Number(x.available) <= 0 ? badge("STOCKED OUT") : Number(x.available) < 5 ? badge("LOW") : badge("HEALTHY")}</td></tr>`,
  );
  return (
    header(
      "Inventory",
      "Live stock balances by location",
      can("inventory.adjust")
        ? `<button class="btn primary" data-modal="adjustment">+ Adjust stock</button>`
        : "",
    ) +
    `<section class="card section">${rows.length ? table(["Product", "Location", "On hand", "Available", "Status"], rows) : empty("No stock balances yet. Receive stock or make an authorised adjustment.")}</section>`
  );
}
// Owner/manager view uses existing tenant- and location-scoped API data only.
 // Technicians retain their separate /technician workspace; no role elevation.
function technicianStock() {
  const authorised = ["OWNER", "ADMIN", "MANAGER"].includes(state.me?.roleKey) &&
    can("team.read") && can("inventory.read");
  if (!authorised) return header("Technician Inventory", "Stock custody by technician") +
    needs("inventory.read");
  const technicians = (state.data.team?.members || [])
    .filter(member => member.active && member.roleKey === "TECHNICIAN");
  const mobile = (state.data.locations || []).filter(location => location.type === "MOBILE");
  const stock = (state.data.inventory || []).filter(balance =>
    mobile.some(location => location.id === balance.locationId));
  const transfers = (state.data.transfers || []).filter(transfer =>
    ["TECHNICIAN_ISSUE", "TECHNICIAN_RETURN_GOOD", "TECHNICIAN_RETURN_FAULTY"]
      .includes(transfer.purpose));
  const byLocation = locationId => technicians.find(member =>
    (member.locationAccess || []).some(access =>
      access.locationId === locationId || access.location?.id === locationId));
  const who = locationId => {
    const member = byLocation(locationId);
    return member ? (member.profile?.displayName || member.userId) : "Not assigned";
  };
  const pending = transfers.filter(transfer =>
    ["REQUESTED", "APPROVED", "IN_TRANSIT"].includes(transfer.status));
  const qtyOnHand = stock.reduce((total, row) => total + Number(row.onHand || 0), 0);
  const actions = '<button class="btn" data-page="stock-control">Manage transfers</button>' +
    (["OWNER", "ADMIN"].includes(state.me?.roleKey)
      ? '<button class="btn primary" data-modal="technician-access">Assign technician</button>'
      : "");
  const locationRows = mobile.map(location => {
    const rows = stock.filter(row => row.locationId === location.id);
    const quantity = rows.reduce((sum, row) => sum + Number(row.onHand || 0), 0);
    return `<tr><td><strong>${h(who(location.id))}</strong></td><td>${h(location.name)}</td><td>${h(rows.length)}</td><td>${h(round(quantity))}</td></tr>`;
  });
  const stockRows = stock.map(row =>
    `<tr><td><strong>${h(row.productVariant?.product?.name || row.productVariant?.name || "Item")}</strong><small>${h(row.productVariant?.sku || "")}</small></td><td>${h(who(row.locationId))}</td><td>${h(row.location?.name || mobile.find(location => location.id === row.locationId)?.name || "Mobile")}</td><td>${h(row.onHand)}</td><td>${h(row.available)}</td></tr>`);
  const transferRows = transfers.map(transfer =>
    `<tr><td><strong>${h(transfer.number)}</strong><small>${h(date(transfer.createdAt))}</small></td><td>${h((transfer.purpose || "").replaceAll("_", " "))}</td><td>${h(transfer.fromLocation?.name || "—")} → ${h(transfer.toLocation?.name || "—")}</td><td>${h(transfer.jobReference || "—")}</td><td>${badge(transfer.status)}</td></tr>`);
  return header("Technician Inventory",
    "Live equipment custody, available stock and warehouse movements for your technicians",
    `<div class="actions">${actions}</div>`) +
    `<div class="grid metric-grid">${metric("Assigned technicians", technicians.length, "Active POS technician roles")}${metric("Mobile stock locations", mobile.length, "Dedicated technician custody")}${metric("Units on hand", round(qtyOnHand), "Across visible mobile locations")}${metric("Pending movements", pending.length, "Requested, approved or in transit")}</div>` +
    `<section class="card section"><h2>Technician custody</h2>${locationRows.length ? table(["Technician", "Stock location", "Stock lines", "Units on hand"], locationRows) : empty("No technician stock locations are assigned. Use Assign technician to create one for an existing team member.")}</section>` +
    `<section class="card section"><h2>Equipment held by technicians</h2>${stockRows.length ? table(["Equipment", "Technician", "Location", "On hand", "Available"], stockRows) : empty("No equipment is held in technician custody yet.")}</section>` +
    `<section class="card section"><h2>Technician movements</h2>${transferRows.length ? table(["Reference", "Movement", "Route", "Job", "Status"], transferRows) : empty("No technician issues or returns recorded yet.")}</section>`;
}

function stockControl() {
  if (!can("inventory.read"))
    return header("Stock Control", "Counts and branch transfers") + needs("inventory.read");
  const transfers = (state.data.transfers || []).map((x) => {
    const actions = [];
    if (can("inventory.transfer") && x.status === "REQUESTED") actions.push(`<button class="btn compact" data-transfer-action="approve" data-transfer="${h(x.id)}">Approve</button>`);
    if (can("inventory.transfer") && x.status === "APPROVED") {
      const controlled = x.purpose === "TECHNICIAN_ISSUE" && x.lines?.some(l =>
        l.productVariant?.product?.productType === "SERIALIZED" ||
        l.productVariant?.product?.productType === "LOT_TRACKED" ||
        l.productVariant?.requiresExpiry);
      if (controlled) actions.push(`<button class="btn compact" data-transfer-allocate="${h(x.id)}">Allocate serials/lots</button>`);
      actions.push(`<button class="btn compact" data-transfer-action="dispatch" data-transfer="${h(x.id)}">Dispatch</button>`);
    }
    if (can("inventory.transfer") && x.status === "IN_TRANSIT") actions.push(`<button class="btn compact primary" data-transfer-action="receive" data-transfer="${h(x.id)}">Receive</button>`);
    return `<tr><td><strong>${h(x.number)}</strong><small>${h(date(x.createdAt))}</small></td><td>${h(x.fromLocation?.name)} → ${h(x.toLocation?.name)}<small>${h((x.purpose || "GENERAL").replaceAll("_", " "))}${x.jobReference ? " · Job " + h(x.jobReference) : ""}</small></td><td>${h(x.lines?.map(l => l.productVariant?.sku + " × " + l.quantity).join(", ") || "—")}</td><td>${badge(x.status)}</td><td><div class="actions">${actions.join("")}</div></td></tr>`;
  });
  const counts = (state.data.stockCounts || []).map((x) => {
    const actions = [];
    if (can("inventory.count") && x.status === "IN_PROGRESS") actions.push(`<button class="btn compact" data-count-action="count" data-count="${h(x.id)}">Enter count</button>`);
    if (can("inventory.count.approve") && x.status === "SUBMITTED") actions.push(`<button class="btn compact primary" data-count-action="complete" data-count="${h(x.id)}">Post variance</button>`);
    return `<tr><td><strong>${h(x.number)}</strong><small>${h(date(x.startedAt || x.createdAt))}</small></td><td>${h((state.data.locations || []).find(l => l.id === x.locationId)?.name || x.locationId)}</td><td>${h(x.type)}</td><td>${badge(x.status)}</td><td><div class="actions">${actions.join("")}</div></td></tr>`;
  });
  return (
    header(
      "Stock control",
      "Cycle counts, stock corrections and location transfers",
      `<div class="actions">${["OWNER","ADMIN"].includes(state.me?.roleKey) ? '<button class="btn" data-modal="warehouse">+ Warehouse</button><button class="btn" data-modal="technician-access">Assign technician</button>' : ""}${can("inventory.count") ? '<button class="btn" data-modal="stock-count">+ Cycle count</button>' : ""}${can("inventory.transfer") ? '<button class="btn primary" data-modal="stock-transfer">+ Transfer stock</button>' : ""}</div>`,
    ) +
    `<div class="split"><section class="card section"><div class="row"><div><h2>Stock transfers</h2><p class="section-note">Move sellable stock between assigned locations</p></div></div>${transfers.length ? table(["Transfer","Route","Items","Status","Actions"],transfers) : empty("No stock transfers yet.")}</section><section class="card section"><div><h2>Cycle counts</h2><p class="section-note">Count selected products and post approved variances</p></div>${counts.length ? table(["Count","Location","Type","Status","Actions"],counts) : empty("No stock counts yet.")}</section></div>`
  );
}
function customers() {
  if (!can("customers.read"))
    return header("Customers", "Customer directory") + needs("customers.read");
  const rows = (state.data.customers || []).map(
    (x) =>
      `<tr><td><strong>${h(x.name)}</strong></td><td>${h(x.email || "—")}</td><td>${h(x.phone || "—")}</td><td>${x.marketingConsent ? badge("OPTED IN") : "—"}</td></tr>`,
  );
  return (
    header(
      "Customers",
      "Customer records and contact details",
      can("customers.write")
        ? `<button class="btn primary" data-modal="customer">+ Add customer</button>`
        : "",
    ) +
    `<section class="card section">${rows.length ? table(["Name", "Email", "Phone", "Marketing"], rows) : empty("No customers yet. Walk-in checkout is available without a customer record.")}</section>`
  );
}
function sales() {
  if (!can("sales.read"))
    return header("Sales", "Transaction history") + needs("sales.read");
  const focused=state.recordHint?.type==="sale";
  const rows = (focused?state.recordSales:(state.data.sales||[])).map(
    (x) =>
      `<tr><td><strong>${h(x.number)}</strong><small>${h(date(x.createdAt))}</small></td><td>${h(x.customer?.name || "Walk-in")}</td><td>${h(x.payments?.map((p) => p.method.replaceAll("_", " ")).join(", ") || "—")}</td><td>${badge(x.status)}</td><td><strong>${cash(x.total)}</strong></td><td> ${!focused && can("sales.refund") && ["COMPLETED","PARTIALLY_REFUNDED"].includes(x.status) ? `<button class="btn compact" data-return="${h(x.id)}">Return / refund</button>` : ""}</td></tr>`,
  );
  return (
    header(
      "Sales history",
      "Recent transactions and payment methods",
      `<button class="btn primary" data-page="register">+ New sale</button>`,
    ) +
    (focused?'<div class="notice">Selected sale (read-only). '+(rows.length?'<a class="btn compact" href="'+h(location.pathname+location.search+location.hash)+'" target="_blank" rel="noopener noreferrer">Open record in new tab</a> ':"")+'<button class="btn compact" data-page="sales">Show recent sales</button></div>':"")+
    `<section class="card section">${rows.length ? table(["Sale", "Customer", "Payment", "Status", "Total", "Actions"], rows) : empty(focused?"Requested sale is unavailable.":"No sales to display.")}</section>`
  );
}
function orders() {
  if (!can("orders.read"))
    return header("Orders", "Quotes, orders, invoices and layaway") + needs("orders.read");
  const rows = (state.data.orders || []).map((x) => {
    const actions = [];
    if (can("orders.write") && ["DRAFT","SENT"].includes(x.status)) {
      if (x.status === "DRAFT") actions.push(`<button class="btn compact" data-order-action="send" data-commerce-order="${h(x.id)}">Send</button>`);
      actions.push(`<button class="btn compact" data-order-action="accept" data-commerce-order="${h(x.id)}">Accept</button>`);
    }
    if (can("orders.write") && !["CANCELLED","EXPIRED","COMPLETED"].includes(x.status) && Number(x.amountPaid) < Number(x.total)) {
      actions.push(`<button class="btn compact" data-order-action="payment" data-commerce-order="${h(x.id)}">Add payment</button>`);
    }
    if (can("orders.write") && ["ACCEPTED","PARTIALLY_PAID","PAID","FULFILLING"].includes(x.status)) {
      actions.push(`<button class="btn compact primary" data-order-action="complete" data-commerce-order="${h(x.id)}">Complete</button>`);
    }
    if (can("orders.write") && !["CANCELLED","COMPLETED"].includes(x.status) && Number(x.amountPaid) <= 0) {
      actions.push(`<button class="btn compact" data-order-action="cancel" data-commerce-order="${h(x.id)}">Cancel</button>`);
    }
    return `<tr><td><strong>${h(x.number)}</strong><small>${h(date(x.createdAt))}</small></td><td>${h(x.type)}</td><td>${h(x.customer?.name || "Walk-in")}</td><td>${badge(x.status)}</td><td><strong>${cash(x.total)}</strong><small>${cash(x.amountPaid)} paid</small></td><td><div class="actions">${actions.join("")}</div></td></tr>`;
  });
  return (
    header(
      "Customer orders",
      "Create and manage quotes, orders, invoices and layaway",
      can("orders.write") ? `<button class="btn primary" data-modal="commerce-order">+ New order</button>` : "",
    ) +
    `<section class="card section">${rows.length ? table(["Order", "Type", "Customer", "Status", "Value", "Actions"], rows) : empty("No customer orders yet.")}</section>`
  );
}
function purchasing() {
  if (!can("procurement.read"))
    return (
      header("Purchasing", "Suppliers and purchase orders") +
      needs("procurement.read")
    );
  const orders = (state.data.purchaseOrders || []).map(
    (x) =>
      `<tr><td><strong>${h(x.number)}</strong></td><td>${h(x.supplier?.name)}</td><td>${h(x.shipTo?.name)}</td><td>${badge(x.status)}</td><td>${h(date(x.expectedAt))}</td><td>${x.status === "DRAFT" && can("procurement.approve") ? `<button class="btn" data-approve="${h(x.id)}">Approve</button>` : ""}${!["RECEIVED", "CLOSED", "CANCELLED"].includes(x.status) && can("receiving.write") ? `<button class="btn" data-receive="${h(x.id)}">Receive</button>` : ""}</td></tr>`,
  );
  const suppliers = (state.data.suppliers || []).map(
    (x) =>
      `<tr><td><strong>${h(x.name)}</strong></td><td>${h(x.quotedLeadDays ?? "—")} days</td><td>${h(x.email || "—")}</td></tr>`,
  );
  return (
    header(
      "Purchasing",
      "Suppliers, lead times and incoming orders",
      can("procurement.write")
        ? `<div class="actions"><button class="btn" data-modal="supplier-link">Link supplier product</button><button class="btn" data-modal="supplier">+ Add supplier</button><button class="btn primary" data-modal="purchase-order">+ Purchase order</button></div>`
        : "",
    ) +
    `<div class="split"><section class="card section"><h2>Purchase orders</h2>${orders.length ? table(["PO", "Supplier", "Destination", "Status", "Expected", "Actions"], orders) : empty("No purchase orders yet. Link a product to a supplier, then create an order.")}</section><section class="card section"><h2>Suppliers</h2>${suppliers.length ? table(["Name", "Lead time", "Email"], suppliers) : empty("No suppliers configured.")}</section></div>`
  );
}
function reports() {
  if (!can("reports.read"))
    return header("Reports & analytics", "Your business KPI history") + needs("reports.read");
  return renderKpiReports({
    report: state.data.trends, period: state.reportPeriod,
    locationId: state.reportLocation, metric: state.reportMetric,
    locations: state.data.locations || [], demo: state.demo, error: state.reportError
  });
}
function replenishment() {
  if (!can("replenishment.read"))
    return (
      header("Replenishment", "Smart stock planning") +
      needs("replenishment.read")
    );
  const rows = (state.data.recommendations || []).map(
    (x) =>
      `<tr><td><strong>${h(x.productVariant?.product?.name || "Product")}</strong><small>${h(x.productVariant?.sku || "")}</small></td><td>${badge(x.status)}</td><td>${h(x.recommendedQty)}</td><td>${h(date(x.orderByAt))}</td><td>${h(x.supplier?.name || "No supplier")}</td><td>${x.supplier && Number(x.recommendedQty) > 0 && can("procurement.write") ? `<input type="checkbox" class="reorder-check" value="${h(x.id)}" aria-label="Select ${h(x.productVariant?.product?.name)}">` : ""}</td></tr>`,
  );
  return (
    header(
      "Smart replenishment",
      "Order timing based on demand, lead time and safety stock",
      `<div class="actions">${can("replenishment.manage") ? '<button class="btn" data-modal="policy">Set reorder policy</button>' : ""}${can("replenishment.run") ? '<button class="btn" data-action="recalculate">Recalculate</button>' : ""}${can("procurement.write") ? '<button class="btn primary" data-action="draft-pos">Create draft POs</button>' : ""}</div>`,
    ) +
    `<section class="card section">${rows.length ? table(["Product", "Status", "Order qty", "Order by", "Supplier", "Select"], rows) : empty("No recommendations yet. Set a replenishment policy and run a calculation.")}</section>`
  );
}
const pages = {
  overview,
  register,
  products,
  inventory,
  "stock-control": stockControl,
  "technician-stock": technicianStock,
  customers,
  sales,
  orders,
  purchasing,
  replenishment,
  reports,
};
function modal(title, contents, id, button = "Save") {
  const old = document.querySelector("#dialog");
  old?.remove();
  const dialog = document.createElement("dialog");
  dialog.id = "dialog";
  dialog.className = "dialog";
  dialog.innerHTML = `<form class="dialog-inner" id="${h(id)}"><h2>${h(title)}</h2>${state.demo ? '<div class="notice warn">Preview only · changes are disabled in demo mode.</div>' : ""}<div class="form-grid">${contents}</div><div class="form-actions"><button class="btn" type="button" data-action="close-dialog">Cancel</button><button class="btn primary" type="submit" ${state.demo ? "disabled" : ""}>${state.demo ? "Preview only" : h(button)}</button></div></form>`;
  document.body.append(dialog);
  dialog.showModal();
  dialog.querySelector("input,select")?.focus();
}
function openModal(name) {
  if (name === "warehouse") {
    modal("Add inventory location", field("name", "Warehouse or store name", "text", "", 'required minlength="2" maxlength="120"') +
      field("code", "Short location code", "text", "", 'required minlength="2" maxlength="24" pattern="[a-zA-Z0-9_-]+"') +
      select("type", "Location type", [["WAREHOUSE","Warehouse"],["STORE","Store"],["OFFICE","Office"]]) +
      field("address", "Address (optional)", "text", "", 'maxlength="300"'),
      "warehouse-form", "Create location");
    return;
  }
  if (name === "technician-access") {
    const members = (state.data.team?.members || []).filter(m => m.active && !["OWNER","ADMIN"].includes(m.roleKey));
    modal("Assign technician stock custody",
      `<div class="field wide notice">This changes the selected member's POS role to Technician. They will lose cashier and warehouse permissions. A dedicated mobile stock location will be created, and their Hub login/MFA stays in place.</div>` +
      select("userId", "Existing Hub team member", members.map(m =>
        [m.userId, (m.profile?.displayName || m.userId) + " · " + m.roleKey])) +
      field("displayName", "Technician display name", "text", "", 'required minlength="2" maxlength="100"'),
      "technician-access-form", "Assign technician");
    return;
  }
  if (name === "allocate-transfer") {
    const transfer = (state.data.transfers || []).find(x => x.id === state.selectedTransfer);
    const line = transfer?.lines?.[0];
    if (!line) return toast("Transfer line is no longer available", true);
    const product = line.productVariant;
    const required = Number(line.quantity);
    const isSerial = product?.product?.productType === "SERIALIZED";
    const serialInputs = isSerial
      ? state.transferSerials.slice(0, 200).map(x =>
          `<label class="stock-choice"><input type="checkbox" class="issue-serial" value="${h(x.id)}"> ${h(x.serialNumber)}</label>`).join("")
      : "";
    const lotInputs = !isSerial
      ? state.transferLots.slice(0, 100).map(x =>
          `<div class="field"><label for="lot-${h(x.id)}">${h(x.lotNumber)} · ${h(x.quantityOnHand)} available</label><input id="lot-${h(x.id)}" class="issue-lot" data-lot="${h(x.id)}" type="number" min="0" max="${h(x.quantityOnHand)}" step="0.0001" value="0"></div>`).join("")
      : "";
    modal("Allocate controlled technician issue",
      `<div class="field wide notice">Transfer ${h(transfer.number)} · ${h(product?.sku)} · exact quantity <strong>${h(required)}</strong>. Select the original warehouse stock units before dispatch.</div>` +
      (isSerial
        ? `<div class="field wide"><strong>Available serial numbers</strong><div class="stock-choice-list">${serialInputs || "No available serials were found at this warehouse."}</div></div>`
        : `<div class="field wide"><strong>Available lots</strong><div class="form-grid">${lotInputs || "No available lots were found at this warehouse."}</div></div>`),
      "allocation-form", "Save allocation");
    return;
  }
  const locations = (state.data.locations || []).map((location) => [location.id, location.name]);
  if (name === "stock-count")
    modal(
      "Start cycle count",
      select("locationId", "Location", locations) +
        select("variantId", "Product", variants().filter((v) => v.trackStock).map((v) => [v.id, `${v.product.name} · ${v.sku}`])) +
        `<div class="field wide"><label for="notes">Notes</label><textarea id="notes" name="notes" maxlength="1000"></textarea></div>`,
      "stock-count-form",
      "Start count",
    );
  if (name === "stock-count-line") {
    const count = state.data.activeStockCount;
    const line = count?.lines?.find((row) => row.id === state.selectedStockCountLine) || count?.lines?.[0];
    if (!count || !line) return toast("Stock count line not found", true);
    state.selectedStockCountLine = line.id;
    const expected = line.expectedQty === undefined ? "" : `<div class="field wide notice">System quantity: <strong>${h(line.expectedQty)}</strong>. Enter the physical quantity you counted.</div>`;
    modal(
      `Count ${count.number}`,
      expected +
        `<div class="field wide"><strong>${h(line.productVariant?.product?.name || "Product")}</strong><div class="muted">${h(line.productVariant?.sku || "")}</div></div>` +
        field("countedQty", "Physical quantity", "number", line.countedQty ?? "", 'required min="0" step="any"') +
        field("notes", "Count note"),
      "stock-count-line-form",
      "Save & submit",
    );
  }
  if (name === "stock-transfer") {
    const simpleVariants = variants().filter((v) => v.trackStock && !["SERIALIZED","LOT_TRACKED"].includes(v.product?.productType) && !v.requiresExpiry);
    modal(
      "Transfer stock",
      `<div class="field wide notice">Standard stock can be transferred here. Lot, expiry and serialized stock stays on the advanced tracked-item workflow until a guided allocation screen is added.</div>` +
        select("fromLocationId", "From location", locations) +
        select("toLocationId", "To location", locations) +
        select("variantId", "Product", simpleVariants.map((v) => [v.id, `${v.product.name} · ${v.sku}`])) +
        field("quantity", "Quantity", "number", "1", 'required min="0.001" step="any"') +
        `<div class="field wide"><label for="notes">Notes</label><textarea id="notes" name="notes" maxlength="1000"></textarea></div>`,
      "stock-transfer-form",
      "Create transfer",
    );
  }
  if (name === "product")
    modal(
      "Add a product",
      field("name", "Product name", "text", "", 'required maxlength="160"') +
        field("sku", "SKU", "text", "", 'required maxlength="100"') +
        field("category", "Category") +
        field(
          "price",
          "Selling price (XCD)",
          "number",
          "",
          'required min="0" step="0.01"',
        ) +
        field("cost", "Unit cost (XCD)", "number", "0", 'min="0" step="0.01"') +
        field(
          "tax",
          "Tax rate (%)",
          "number",
          "0",
          'min="0" max="100" step="0.01"',
        ) +
        select("kind", "Product type", [
          ["STANDARD", "Stocked product"],
          ["SERVICE", "Service"],
          ["NON_STOCK", "Non-stock item"],
        ]) +
        `<div class="field"><label><input type="checkbox" name="trackStock" checked> Track stock</label></div>`,
      "product-form",
      "Create product",
    );
  if (name === "customer")
    modal(
      "Add a customer",
      field("name", "Full name", "text", "", "required") +
        field("email", "Email", "email") +
        field("phone", "Phone", "tel") +
        `<div class="field wide"><label><input type="checkbox" name="marketingConsent"> Customer opted in to marketing</label></div>`,
      "customer-form",
      "Create customer",
    );
  if (name === "supplier")
    modal(
      "Add a supplier",
      field("name", "Supplier name", "text", "", "required") +
        field("email", "Email", "email") +
        field("phone", "Phone", "tel") +
        field(
          "lead",
          "Quoted lead time (days)",
          "number",
          "14",
          'min="0" max="365"',
        ),
      "supplier-form",
      "Create supplier",
    );
  if (name === "supplier-link")
    modal(
      "Link a product to a supplier",
      select(
        "supplierId",
        "Supplier",
        (state.data.suppliers || []).map((s) => [s.id, s.name]),
      ) +
        select(
          "variantId",
          "Product",
          variants()
            .filter((v) => v.trackStock)
            .map((v) => [v.id, `${v.product.name} · ${v.sku}`]),
        ) +
        field(
          "cost",
          "Supplier unit cost (XCD)",
          "number",
          "",
          'required min="0" step="0.01"',
        ) +
        field(
          "moq",
          "Minimum order quantity",
          "number",
          "0",
          'required min="0" step="any"',
        ) +
        field(
          "casePack",
          "Case pack",
          "number",
          "1",
          'required min="0.001" step="any"',
        ) +
        `<div class="field wide"><label><input type="checkbox" name="preferred"> Preferred supplier for this product</label></div>`,
      "supplier-link-form",
      "Link product",
    );
  if (name === "commerce-order")
    modal(
      "Create customer order",
      select("locationId", "Location", locations) +
        select("customerId", "Customer (optional)", (state.data.customers || []).map((x) => [x.id, x.name]), "Walk-in customer") +
        select("type", "Order type", [["QUOTE","Quote"],["ORDER","Order"],["INVOICE","Invoice"],["LAYAWAY","Layaway"]]) +
        select("variantId", "Product", variants().map((v) => [v.id, `${v.product.name} · ${v.sku}`])) +
        field("quantity", "Quantity", "number", "1", 'required min="0.001" step="any"') +
        (can("sales.discount") ? field("discount", "Line discount (XCD)", "number", "0", 'min="0" step="0.01"') : "") +
        field("depositRequired", "Deposit required (XCD, optional)", "number", "", 'min="0" step="0.01"') +
        field("validUntil", "Valid until", "date") +
        field("dueAt", "Payment due", "date") +
        `<div class="field wide"><label for="notes">Notes</label><textarea id="notes" name="notes" maxlength="2000"></textarea></div>`,
      "commerce-order-form",
      "Create order",
    );
  if (name === "order-payment") {
    const order = (state.data.orders || []).find((row) => row.id === state.selectedCommerceOrder);
    if (!order) return toast("Order not found", true);
    const outstanding = Math.max(0, round(Number(order.total) - Number(order.amountPaid)));
    modal(
      `Payment · ${order.number}`,
      `<div class="field wide notice">Outstanding balance <strong>${cash(outstanding)}</strong></div>` +
        select("method", "Payment method", [["CASH","Cash"],["EXTERNAL_TERMINAL","External card terminal"],["BANK_TRANSFER","Bank transfer"],["MOBILE_WALLET","Mobile wallet"]]) +
        field("amount", "Amount (XCD)", "number", outstanding.toFixed(2), `required min="0.01" max="${outstanding}" step="0.01"`) +
        field("providerRef", "External payment reference (non-cash)"),
      "order-payment-form",
      "Record payment",
    );
  }
  if (name === "purchase-order")
    modal(
      "Create purchase order",
      `<div class="field wide notice">Link the product to this supplier before creating an order.</div>` +
        select(
          "supplierId",
          "Supplier",
          (state.data.suppliers || []).map((s) => [s.id, s.name]),
        ) +
        select("locationId", "Delivery location", locations) +
        select(
          "variantId",
          "Product",
          variants()
            .filter((v) => v.trackStock)
            .map((v) => [v.id, `${v.product.name} · ${v.sku}`]),
        ) +
        field(
          "quantity",
          "Order quantity",
          "number",
          "",
          'required min="0.001" step="any"',
        ) +
        field("expectedAt", "Expected delivery", "date") +
        field("notes", "Notes"),
      "purchase-order-form",
      "Create draft order",
    );
  if (name === "policy")
    modal(
      "Set reorder policy",
      select("locationId", "Location", locations) +
        select(
          "variantId",
          "Product",
          variants()
            .filter((v) => v.trackStock)
            .map((v) => [v.id, `${v.product.name} · ${v.sku}`]),
        ) +
        select(
          "supplierId",
          "Preferred supplier (linked products only)",
          (state.data.suppliers || []).map((s) => [s.id, s.name]),
          "No preferred supplier",
        ) +
        field(
          "safety",
          "Safety stock units",
          "number",
          "0",
          'required min="0" step="any"',
        ) +
        field(
          "review",
          "Review period (days)",
          "number",
          "14",
          'required min="1" max="365"',
        ) +
        field(
          "lead",
          "Planning lead time (days)",
          "number",
          "14",
          'min="0" max="365"',
        ) +
        field(
          "demand",
          "Daily demand override (optional)",
          "number",
          "",
          'min="0" step="any"',
        ),
      "policy-form",
      "Save policy",
    );
  if (name === "receipt") {
    const order = (state.data.purchaseOrders || []).find(
      (po) => po.id === state.selectedOrder,
    );
    if (!order) return toast("Purchase order not found", true);
    const lines = order.lines.filter(
      (line) => Number(line.orderedQty) > Number(line.receivedQty),
    );
    if (!lines.length)
      return toast("Nothing remains to receive on this order", true);
    modal(
      `Receive ${order.number}`,
      select(
        "lineId",
        "Purchase order line",
        lines.map((line) => [
          line.id,
          `${line.productVariant?.sku || "Product"} · ${round(Number(line.orderedQty) - Number(line.receivedQty))} outstanding`,
        ]),
      ) +
        field(
          "quantity",
          "Quantity received",
          "number",
          "",
          'required min="0.001" step="any"',
        ) +
        field("lot", "Lot number (for lot-tracked products)") +
        field("expiry", "Expiry date (if required)", "date") +
        `<div class="field wide"><label for="serials">Serial numbers (one per line, if serialized)</label><textarea id="serials" name="serials"></textarea></div>` +
        field(
          "additionalCosts",
          "Additional landed costs (XCD)",
          "number",
          "0",
          'min="0" step="0.01"',
        ),
      "receipt-form",
      "Receive stock",
    );
  }
  if (name === "adjustment")
    modal(
      "Adjust stock",
      select("locationId", "Location", locations) +
        select(
          "variantId",
          "Product",
          variants()
            .filter((v) => v.trackStock)
            .map((v) => [v.id, `${v.product.name} · ${v.sku}`]),
        ) +
        select("type", "Movement", [
          ["ADJUSTMENT_GAIN", "Add stock"],
          ["ADJUSTMENT_LOSS", "Remove stock"],
          ["DAMAGE", "Damage"],
          ["EXPIRY", "Expired"],
        ]) +
        field(
          "quantity",
          "Quantity",
          "number",
          "",
          'required min="0.001" step="any"',
        ) +
        `<div class="field wide"><label for="reason">Reason</label><textarea id="reason" name="reason" required minlength="3" maxlength="500"></textarea></div>`,
      "adjustment-form",
      "Record adjustment",
    );
  if (name === "offline-checkout") {
    try {
      const estimate = offlineEstimate();
      modal("Record offline cash", `<div class="field wide notice">Catalogue total ${cash(estimate.total)}. Verify reserved quantities and physical stock before accepting cash. This sale stays pending until sync.</div>` +
        field("paid", "Cash received (XCD)", "number", estimate.total.toFixed(2),
          'required min="0.01" step="0.01"') +
        `<div class="field wide">Reference: ${h(state.reference)}</div>`,
        "offline-form", "Save pending cash sale");
    } catch (error) { toast(error.message, true); }
    return;
  }
  if (name === "checkout") {
    const t = totals();
    modal(
      "Complete sale",
      `<div class="field wide notice">${state.cart.length} item(s) · estimated total <strong>${cash(t.total)}</strong>. Server totals may change if promotions or customer pricing apply.</div>` +
        select(
          "customerId",
          "Customer (optional)",
          (state.data.customers || []).map((x) => [x.id, x.name]),
          "Walk-in customer",
        ) +
        select("method", "Payment method", [
          ["CASH", "Cash"],
          ["EXTERNAL_TERMINAL", "External card terminal"],
          ["BANK_TRANSFER", "Bank transfer"],
          ["MOBILE_WALLET", "Mobile wallet"],
        ]) +
        field(
          "paid",
          "Amount received (XCD)",
          "number",
          t.total.toFixed(2),
          'required min="0.01" step="0.01"',
        ) +
        field(
          "providerRef",
          "External payment reference (required unless cash)",
        ) +
        `<div class="field wide"><label for="memo">Sale reference</label><input id="memo" value="${h(state.reference)}" readonly></div>`,
      "checkout-form",
      "Complete sale",
    );
  }
  if (name === "return") {
    const sale = (state.data.sales || []).find((row) => row.id === state.selectedSale);
    if (!sale) return toast("Sale not found", true);
    const lines = sale.lines || [];
    if (!lines.length) return toast("This sale has no returnable lines", true);
    if (!state.selectedReturnLine || !lines.some((line) => line.id === state.selectedReturnLine)) {
      state.selectedReturnLine = lines[0].id;
    }
    const line = lines.find((row) => row.id === state.selectedReturnLine);
    const variant = line?.productVariant;
    const isSerialized = variant?.product?.productType === "SERIALIZED";
    const requiresLot = variant?.product?.productType === "LOT_TRACKED" || variant?.requiresExpiry;
    const customerRequiredMethods = sale.customerId ? [["STORE_CREDIT", "Store credit"]] : [];
    const lineOptions = lines.map((row) =>
      `<option value="${h(row.id)}" ${row.id === state.selectedReturnLine ? "selected" : ""}>${h(row.description)} · ${h(row.quantity)} sold · ${cash(row.lineTotal)}</option>`
    ).join("");
    const trackingFields = isSerialized
      ? `<div class="field"><label for="serialId">Serial number</label><select id="serialId" name="serialId" required><option value="">Select…</option>${(line.serials || []).map((row) => `<option value="${h(row.serialId)}">${h(row.serial?.serialNumber || row.serialId)}</option>`).join("")}</select></div>`
      : requiresLot
        ? `<div class="field"><label for="lotId">Lot</label><select id="lotId" name="lotId" required><option value="">Select…</option>${(line.lotAllocations || []).map((row) => `<option value="${h(row.lotId)}">${h(row.lot?.lotNumber || row.lotId)} · ${h(row.quantity)} sold</option>`).join("")}</select></div>`
        : "";
    modal(
      `Return ${sale.number}`,
      `<div class="field wide notice">Refunds are calculated from the original line total. The server validates previous returns before posting stock or money.</div>` +
        `<div class="field wide"><label for="return-line-select">Item</label><select id="return-line-select" name="saleLineId" required>${lineOptions}</select></div>` +
        field("quantity", "Quantity to return", "number", isSerialized ? "1" : "1", `required min="0.001" max="${h(line.quantity)}" step="${isSerialized ? "1" : "any"}"`) +
        trackingFields +
        `<div class="field"><label><input type="checkbox" name="restock" checked> Return to sellable stock</label></div>` +
        select("method", "Refund method", [["CASH","Cash"],["EXTERNAL_TERMINAL","External card terminal"],["BANK_TRANSFER","Bank transfer"],["MOBILE_WALLET","Mobile wallet"],...customerRequiredMethods]) +
        field("providerRef", "External refund reference (non-cash)") +
        `<div class="field wide"><label for="reason">Return reason</label><textarea id="reason" name="reason" required minlength="3" maxlength="500"></textarea></div>`,
      "return-form",
      "Complete return",
    );
  }
  if (name === "open-register")
    modal(
      "Open register",
      field(
        "float",
        "Opening cash float (XCD)",
        "number",
        "0",
        'required min="0" step="0.01"',
      ),
      "open-form",
      "Open register",
    );
  if (name === "close-register")
    modal(
      "Close register",
      field(
        "cash",
        "Cash counted (XCD)",
        "number",
        "",
        'required min="0" step="0.01"',
      ) + field("notes", "Notes"),
      "close-form",
      "Close register",
    );
}
async function connect(token, tenant) {
  rememberRecordHint(null);
  clearWorkspaceData();
  const generation=workspaceGeneration;
  state.token = token.trim();
  state.tenant = tenant.trim();
  state.demo = false;
  state.data = {};
  state.loadErrors = {};
  state.lastRegisterClose = null;
  try {
    const me = await api("/v1/me");
    if (generation !== workspaceGeneration) return;
    state.me = me;
    state.tenant = state.me.tenantId;
    await load();
    render();
    toast("Workspace connected");
  } catch (err) {
    if (generation !== workspaceGeneration) return;
    clearWorkspaceData();
    renderUnauthenticated();
    toast(`Could not connect: ${err.message}`, true);
  }
}
// A Hub popup can transfer its short-lived POS JWT without putting it in a URL.
// The API still verifies issuer, audience, signature and active membership.
const hubOrigin = "https://hub.v79sl.com";
window.addEventListener("message", (event) => {
  if (event.origin !== hubOrigin || event.source !== window.opener) return;
  const data = event.data;
  if (
    data?.type === "v79-pos-auth" &&
    typeof data.accessToken === "string" &&
    typeof data.tenantId === "string"
  ) {
    markHubLaunch();
    renderConnecting("Verifying your secure Hub session…");
    fetch('/auth/exchange', {
      method: 'POST',
      headers: { Authorization: `Bearer ${data.accessToken}` },
      cache: 'no-store'
    })
      .then(async response => {
        if (!response.ok) throw Error((await response.json().catch(() => ({}))).error || 'Hub session exchange failed');
        return connectCookie();
      })
      .catch(() => { renderHubReconnect(); toast("Open POS from your Hub workspace again.", true); });
  }
});
if (window.opener)
  window.opener.postMessage({ type: "v79-pos-ready" }, hubOrigin);
const params = new URLSearchParams(location.hash.replace(/^#/, ""));
let nativeNavigationRevision=0;
function rememberRecordHint(hint,push=false,keepPage=!!hint||push){
  const prior=history.state&&typeof history.state==="object"?history.state:{};
  const next={...prior};
  delete next.v79PosRecordHint;delete next.v79PosNativePage;
  if(keepPage&&state.me?.userId&&state.tenant&&!state.demo)
    next.v79PosNativePage={tenantId:state.tenant,userId:state.me.userId,page:state.page};
  if(hint&&state.me?.userId&&state.tenant&&!state.demo)
    next.v79PosRecordHint={tenantId:state.tenant,userId:state.me.userId,type:hint.type,id:hint.id};
  // A native record locator is not a launch credential. Keep it in the
  // fragment (never sent to a server or referrer) and bind it to the tenant.
  const fragment=hint&&state.me?.userId&&state.tenant&&!state.demo
    ? "#"+new URLSearchParams({record:hint.type+":"+hint.id,workspace:state.tenant}).toString():"";
  history[push?"pushState":"replaceState"](next,"",location.pathname+location.search+fragment);
}
async function restoreNativeHistory(){
  const revision=++nativeNavigationRevision;
  if(!state.me||state.demo)return;
  if(state.busy||document.querySelector("#dialog")||state.cart.length){
    rememberRecordHint(state.recordHint,false,true);
    toast("Finish the active checkout or close the form before using browser history.",true);return;
  }
  const current=verifiedScope(),target=history.state?.v79PosNativePage,hint=history.state?.v79PosRecordHint;
  try{
    const me=await api("/v1/me");
    if(!current()||revision!==nativeNavigationRevision)return;
    if(me.userId!==state.me.userId||me.tenantId!==state.tenant){
      clearWorkspaceData();rememberRecordHint(null);renderUnauthenticated();return;
    }
    if(state.busy||document.querySelector("#dialog")||state.cart.length){rememberRecordHint(state.recordHint,false,true);return;}
    state.me=me;
    const exact=target?.tenantId===me.tenantId&&target?.userId===me.userId;
    const page=exact&&Object.hasOwn(pagePermissions,target.page)&&visibleTabs().some(([id])=>id===target.page)?target.page:visibleTabs()[0]?.[0]||"overview";
    const validHint=exact&&hint?.tenantId===me.tenantId&&hint?.userId===me.userId&&
      /^(product|sale):[A-Za-z0-9_-]{1,128}$/.test(hint.type+":"+hint.id)&&
      page===(hint.type==="product"?"products":"sales");
    state.page=page;state.recordHint=validHint?{type:hint.type,id:hint.id}:null;state.recordSales=[];state.search="";
    rememberRecordHint(state.recordHint,false,true);render();
    await load();
    if(current()&&revision===nativeNavigationRevision){render();if(page==="reports")await loadTrends();}
  }catch(error){if(current()&&revision===nativeNavigationRevision){rememberRecordHint(state.recordHint,false,true);toast("History view unavailable. Reconnect or refresh.",true);}}
}
window.addEventListener("popstate",()=>void restoreNativeHistory());
async function connectCookie(recordId,restoreHint=false) {
  clearWorkspaceData();
  const generation=workspaceGeneration;
  const me=await api('/v1/me');
  if(generation!==workspaceGeneration)return;
  state.me=me;
  state.tenant = state.me.tenantId;
  const saved=restoreHint?history.state?.v79PosRecordHint:null;
  const fragment=new URLSearchParams(location.hash.replace(/^#/,""));
  // A new tab may reopen a native locator with an existing authenticated
  // cookie. A history entry owned by another actor/tenant never restores.
  const candidate=typeof recordId==="string"?recordId:
    saved?(saved.tenantId===me.tenantId&&saved.userId===me.userId?String(saved.type)+":"+String(saved.id):""):
    restoreHint&&!fragment.has("ticket")&&fragment.getAll("record").length===1&&fragment.getAll("workspace").length===1&&
      fragment.get("workspace")===me.tenantId?fragment.get("record")||"":"";

  const savedPage=restoreHint?history.state?.v79PosNativePage:null;
  if(savedPage?.tenantId===me.tenantId&&savedPage?.userId===me.userId&&
     Object.hasOwn(pagePermissions,savedPage.page)&&visibleTabs().some(([id])=>id===savedPage.page))
    state.page=savedPage.page;
  if(/^(product|sale):[A-Za-z0-9_-]{1,128}$/.test(candidate)){
    const [type,id]=candidate.split(":");
    if(can(type==="product"?"catalogue.read":"sales.read")){
      state.recordHint={type,id};state.page=type==="product"?"products":"sales";
    }
  }
  rememberRecordHint(state.recordHint,false,true);
  await load();
  if(generation===workspaceGeneration)render();
}
if (params.has('ticket')) {
  const ticket = params.get('ticket');
  markHubLaunch();
  rememberRecordHint(null);
  renderConnecting("Verifying your secure Hub launch…");
  fetch('/auth/launch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket }), cache: 'no-store' })
    .then(async response => { if (!response.ok) throw Error((await response.json().catch(() => ({}))).error || 'Hub launch failed'); const result=await response.json();return connectCookie(result.recordId); })
    .catch(() => { renderHubReconnect(); toast("Open POS from your Hub workspace again.", true); });
} else {
  renderConnecting("Checking your Hub workspace session…");
  connectCookie(undefined,true).catch(() => {rememberRecordHint(null);renderUnauthenticated();});
}
document.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.target;
  if (form.id === "connect-form") {
    const v = new FormData(form);
    return connect(String(v.get("token") || ""), String(v.get("tenant") || ""));
  }
  if(form.id==="offline-allocation-form") {
    if(state.busy)return;
    const allocations=[...new FormData(form).entries()].filter(([name,value])=>name.startsWith("allocation:")&&Number(value)>0)
      .map(([name,value])=>({productVariantId:name.slice(11),quantity:Number(value)}));
    const current=verifiedScope();
    try {await prepareOfflineCash(allocations);if(current())document.querySelector("#dialog")?.remove();}
    catch(error){if(current())toast(error.message,true);}
    return;
  }
  if (state.busy) return;
  const formGeneration=workspaceGeneration;
  const formCurrent=()=>formGeneration===workspaceGeneration;
  state.busy = true;
  const button = form.querySelector("[type=submit]");
  if (button) button.disabled = true;
  const v = new FormData(form);
  try {
    let result;
    switch (form.id) {
      case "offline-backup-form":
      case "offline-restore-form": {
        if (!state.me || state.demo || !can("sales.create")) throw Error("Sign in to the authorised cashier workspace.");
        const current=verifiedScope(), tenant=state.tenant, user=state.me.userId;
        const passphrase=String(v.get("passphrase")||"");
        if(form.id==="offline-backup-form") {
          if(passphrase!==String(v.get("confirmPassphrase")||"")) throw Error("Passphrases do not match.");
          const encrypted=await exportCashRecovery(tenant,user,passphrase);
          if(!current())return;
          const url=URL.createObjectURL(new Blob([encrypted],{type:"application/json"}));
          const link=document.createElement("a");link.href=url;link.download="v79-pos-cash-recovery.json";
          link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
          toast("Encrypted recovery file prepared. Keep it and its passphrase separate.");
        } else {
          const file=v.get("recoveryFile");
          if(!(file instanceof File)||!file.size||file.size>2*1024*1024)throw Error("Select a recovery file up to 2 MB.");
          const result=await importCashRecovery(tenant,user,passphrase,await file.text(),current);
          if(!current())return;
          const pending=await pendingSales(tenant,user);
          if(!current())return;
          const registerId=state.selectedRegister;
          const device=registerId?await getDevice(tenant,registerId):null;
          if(!current())return;
          if(state.selectedRegister===registerId)state.offlineDevice=device;
          state.pendingOffline=pending;
          toast(`${result.added} restored; ${result.existing} existing references retained. Sync to verify with server.`);
        }
        document.querySelector("#dialog")?.remove(); render(); return;
      }
      case "offline-form":
        await saveOfflineCash(Number(v.get("paid")));
        if(!formCurrent())return;
        document.querySelector("#dialog")?.close();
        document.querySelector("#dialog")?.remove();
        render();
        return;
      case "warehouse-form":
        result = await api("/v1/locations", {
          method: "POST",
          body: JSON.stringify({ name: String(v.get("name")).trim(), code: String(v.get("code")).trim(),
            type: v.get("type"), address: String(v.get("address") || "").trim() || undefined })
        });
        break;
      case "technician-access-form": {
        const userId = String(v.get("userId"));
        const member = (state.data.team?.members || []).find(m => m.userId === userId);
        if (!member || !member.active || ["OWNER","ADMIN"].includes(member.roleKey)) throw Error("Select an eligible Hub team member.");
        if (member.roleKey !== "TECHNICIAN") {
          await api("/v1/team", { method: "POST", body: JSON.stringify({
            userId, roleKey: "TECHNICIAN", locationIds: [] }) });
        }
        result = await api("/v1/technician/assign", { method: "POST",
          body: JSON.stringify({ userId, displayName: String(v.get("displayName")).trim() }) });
        break;
      }
      case "stock-count-form":
        result = await api("/v1/stock-counts", {
          method: "POST",
          body: JSON.stringify({
            locationId: v.get("locationId"),
            type: "CYCLE",
            productVariantIds: [v.get("variantId")],
            notes: v.get("notes") || undefined
          })
        });
        break;
      case "stock-count-line-form": {
        const count = state.data.activeStockCount;
        const line = count?.lines?.find((row) => row.id === state.selectedStockCountLine);
        if (!count || !line) throw Error("Stock count line not found.");
        await api(`/v1/stock-counts/${encodeURIComponent(count.id)}/lines/${encodeURIComponent(line.id)}`, {
          method: "PATCH",
          body: JSON.stringify({ countedQty: Number(v.get("countedQty")), notes: v.get("notes") || undefined })
        });
        result = await api(`/v1/stock-counts/${encodeURIComponent(count.id)}/submit`, { method: "POST" });
        state.data.activeStockCount = null;
        state.selectedStockCount = "";
        state.selectedStockCountLine = "";
        break;
      }
      case "allocation-form": {
        const transfer = (state.data.transfers || []).find(t => t.id === state.selectedTransfer);
        if (!transfer || transfer.status !== "APPROVED" || transfer.purpose !== "TECHNICIAN_ISSUE") {
          throw Error("Only an approved technician stock issue can be allocated here.");
        }
        const serialNumberIds = [...document.querySelectorAll(".issue-serial:checked")].map(x => x.value);
        const lotAllocations = [...document.querySelectorAll(".issue-lot")].map(x =>
          ({ lotId: x.dataset.lot, quantity: Number(x.value) })).filter(x => x.quantity > 0);
        const required = Number(transfer.lines?.[0]?.quantity);
        const isSerial = transfer.lines?.[0]?.productVariant?.product?.productType === "SERIALIZED";
        if (isSerial && serialNumberIds.length !== required) throw Error("Select exactly " + required + " serial numbers.");
        if (!isSerial && Math.abs(lotAllocations.reduce((a, x) => a + x.quantity, 0) - required) > 0.0001) {
          throw Error("Select lot quantities totalling exactly " + required + ".");
        }
        result = await api(`/v1/transfers/${encodeURIComponent(transfer.id)}/allocate`, {
          method: "POST", body: JSON.stringify({ serialNumberIds, lotAllocations })
        });
        state.selectedTransfer = "";
        break;
      }
      case "stock-transfer-form": {
        const fromLocationId = String(v.get("fromLocationId"));
        const toLocationId = String(v.get("toLocationId"));
        if (fromLocationId === toLocationId) throw Error("Choose two different locations.");
        result = await api("/v1/transfers", {
          method: "POST",
          body: JSON.stringify({
            fromLocationId,
            toLocationId,
            notes: v.get("notes") || undefined,
            lines: [{ productVariantId: v.get("variantId"), quantity: Number(v.get("quantity")), lotAllocations: [], serialNumberIds: [] }]
          })
        });
        break;
      }
      case "product-form":
        result = await api("/v1/products", {
          method: "POST",
          body: JSON.stringify({
            name: v.get("name"),
            category: v.get("category") || undefined,
            productType: v.get("kind") || "STANDARD",
            variants: [
              {
                sku: v.get("sku"),
                name: "Standard",
                sellPrice: Number(v.get("price")),
                baseCost: Number(v.get("cost") || 0),
                taxRate: Number(v.get("tax") || 0) / 100,
                trackStock:
                  v.get("kind") === "SERVICE" ? false : v.has("trackStock"),
              },
            ],
          }),
        });
        break;
      case "customer-form":
        result = await api("/v1/customers", {
          method: "POST",
          body: JSON.stringify({
            name: v.get("name"),
            email: v.get("email") || undefined,
            phone: v.get("phone") || undefined,
            marketingConsent: v.has("marketingConsent"),
          }),
        });
        break;
      case "supplier-form":
        result = await api("/v1/suppliers", {
          method: "POST",
          body: JSON.stringify({
            name: v.get("name"),
            email: v.get("email") || undefined,
            phone: v.get("phone") || undefined,
            quotedLeadDays: Number(v.get("lead") || 0),
          }),
        });
        break;
      case "supplier-link-form":
        result = await api(
          `/v1/suppliers/${encodeURIComponent(v.get("supplierId"))}/products`,
          {
            method: "POST",
            body: JSON.stringify({
              productVariantId: v.get("variantId"),
              unitCost: Number(v.get("cost")),
              minimumOrderQty: Number(v.get("moq")),
              casePack: Number(v.get("casePack")),
              preferred: v.has("preferred"),
            }),
          },
        );
        break;
      case "commerce-order-form":
        result = await api("/v1/orders", {
          method: "POST",
          body: JSON.stringify({
            locationId: v.get("locationId"),
            customerId: v.get("customerId") || undefined,
            type: v.get("type"),
            depositRequired: v.get("depositRequired") === "" ? undefined : Number(v.get("depositRequired")),
            validUntil: v.get("validUntil") || undefined,
            dueAt: v.get("dueAt") || undefined,
            notes: v.get("notes") || undefined,
            lines: [{
              productVariantId: v.get("variantId"),
              quantity: Number(v.get("quantity")),
              discount: can("sales.discount") ? Number(v.get("discount") || 0) : 0
            }]
          })
        });
        break;
      case "order-payment-form": {
        const order = (state.data.orders || []).find((row) => row.id === state.selectedCommerceOrder);
        if (!order) throw Error("Order not found.");
        const method = String(v.get("method"));
        const providerRef = String(v.get("providerRef") || "").trim();
        if (method !== "CASH" && !providerRef) throw Error("An external payment reference is required for non-cash payments.");
        const register = currentRegister();
        result = await api(`/v1/orders/${encodeURIComponent(order.id)}/payments`, {
          method: "POST",
          body: JSON.stringify({
            ...(register?.sessions?.[0]?.id ? { registerSessionId: register.sessions[0].id } : {}),
            method,
            amount: Number(v.get("amount")),
            ...(providerRef ? { providerRef } : {})
          })
        });
        break;
      }
      case "purchase-order-form":
        result = await api("/v1/purchase-orders", {
          method: "POST",
          body: JSON.stringify({
            supplierId: v.get("supplierId"),
            shipToLocationId: v.get("locationId"),
            expectedAt: v.get("expectedAt") || undefined,
            notes: v.get("notes") || undefined,
            lines: [
              {
                productVariantId: v.get("variantId"),
                orderedQty: Number(v.get("quantity")),
              },
            ],
          }),
        });
        break;
      case "policy-form":
        result = await api("/v1/replenishment/policies", {
          method: "PUT",
          body: JSON.stringify({
            locationId: v.get("locationId"),
            productVariantId: v.get("variantId"),
            preferredSupplierId: v.get("supplierId") || undefined,
            safetyStockQty: Number(v.get("safety")),
            reviewPeriodDays: Number(v.get("review")),
            manualLeadDays:
              v.get("lead") === "" ? undefined : Number(v.get("lead")),
            manualDailyDemand:
              v.get("demand") === "" ? undefined : Number(v.get("demand")),
            enabled: true,
          }),
        });
        break;
      case "receipt-form": {
        const po = (state.data.purchaseOrders || []).find(
          (x) => x.id === state.selectedOrder,
        );
        const line = po?.lines.find((x) => x.id === v.get("lineId"));
        if (!line) throw Error("Select an outstanding purchase-order line.");
        const qty = Number(v.get("quantity"));
        if (qty > Number(line.orderedQty) - Number(line.receivedQty))
          throw Error("Quantity exceeds the outstanding amount.");
        const product = variants().find((x) => x.id === line.productVariantId);
        const requiresLot =
          product?.product.productType === "LOT_TRACKED" ||
          product?.requiresExpiry;
        const isSerialized = product?.product.productType === "SERIALIZED";
        const serialNumbers = String(v.get("serials") || "")
          .split(/[\n,]+/)
          .map((x) => x.trim())
          .filter(Boolean);
        if (requiresLot && !String(v.get("lot") || "").trim())
          throw Error("A lot number is required for this product.");
        if (product?.requiresExpiry && !v.get("expiry"))
          throw Error("An expiry date is required for this product.");
        if (isSerialized && serialNumbers.length !== qty)
          throw Error("Provide one serial number per unit.");
        result = await api(
          `/v1/purchase-orders/${encodeURIComponent(po.id)}/receive`,
          {
            method: "POST",
            body: JSON.stringify({
              lines: [
                {
                  purchaseOrderLineId: line.id,
                  receivedQty: qty,
                  lots: requiresLot
                    ? [
                        {
                          lotNumber: String(v.get("lot")).trim(),
                          quantity: qty,
                          expiryDate: v.get("expiry") || undefined,
                        },
                      ]
                    : [],
                  serialNumbers: isSerialized ? serialNumbers : [],
                },
              ],
              additionalCosts: Number(v.get("additionalCosts") || 0),
            }),
          },
        );
        break;
      }
      case "adjustment-form":
        result = await api("/v1/inventory/adjustments", {
          method: "POST",
          body: JSON.stringify({
            locationId: v.get("locationId"),
            productVariantId: v.get("variantId"),
            type: v.get("type"),
            quantity: Number(v.get("quantity")),
            reason: v.get("reason"),
          }),
        });
        break;
      case "return-form": {
        const sale = (state.data.sales || []).find((row) => row.id === state.selectedSale);
        const line = sale?.lines?.find((row) => row.id === v.get("saleLineId"));
        if (!sale || !line) throw Error("Sale line not found.");
        const qty = Number(v.get("quantity"));
        const variant = line.productVariant;
        const isSerialized = variant?.product?.productType === "SERIALIZED";
        const requiresLot = variant?.product?.productType === "LOT_TRACKED" || variant?.requiresExpiry;
        if (isSerialized && qty !== 1) throw Error("Serialized returns must be processed one unit at a time.");
        const method = String(v.get("method"));
        const providerRef = String(v.get("providerRef") || "").trim();
        const quote = await api(`/v1/sales/${encodeURIComponent(sale.id)}/return-quote`, {
          method: "POST", body: JSON.stringify({ saleLineId: line.id, quantity: qty })
        });
        if (typeof quote.amount !== "string" || !/^[0-9]+[.][0-9]{2}$/.test(quote.amount)) throw Error("Invalid refund quote.");
        const refundAmount = Number(quote.amount);
        if (refundAmount > 0 && !["CASH","STORE_CREDIT"].includes(method) && !providerRef) throw Error("An external refund reference is required for this method.");
        if (!window.confirm(`Confirm return with refund of ${cash(refundAmount)}?`)) return;
        result = await api(`/v1/sales/${encodeURIComponent(sale.id)}/returns`, {
          method: "POST",
          body: JSON.stringify({
            reason: String(v.get("reason") || "").trim(),
            lines: [{
              saleLineId: line.id,
              quantity: qty,
              restock: v.has("restock"),
              lotAllocations: requiresLot ? [{ lotId: String(v.get("lotId")), quantity: qty }] : [],
              serialNumberIds: isSerialized ? [String(v.get("serialId"))] : []
            }],
            refunds: refundAmount === 0 ? [] : [{
              method,
              amount: refundAmount,
              ...(providerRef ? { providerRef } : {})
            }]
          })
        });
        state.selectedSale = "";
        state.selectedReturnLine = "";
        toast(`Return ${result.number || ""} completed · ${cash(result.total || refundAmount)}`);
        break;
      }
      case "open-form":
        result = await api(
          `/v1/registers/${encodeURIComponent(state.selectedRegister)}/open`,
          {
            method: "POST",
            body: JSON.stringify({ openingFloat: Number(v.get("float")) }),
          },
        );
        state.lastRegisterClose = null;
        break;
      case "close-form": {
        const r = currentRegister();
        const tenantId = state.tenant;
        const userId = state.me?.userId;
        const sessionId = r?.sessions?.[0]?.id;
        if (!r || !sessionId || !userId) throw Error("An authorised open register is required.");
        if (!state.demo) {
          let pending;
          try { pending = await hasPendingRegisterSales(tenantId, r.id); }
          catch {
            if (state.offlineDevice || state.pendingOffline.length)
              throw Error("Offline cash storage could not be checked. Reconcile pending sales before closing.");
          }
          if (pending) throw Error("This browser holds pending cash sales for this register. Sync or reconcile them before closing.");
        }
        if (state.tenant !== tenantId || state.me?.userId !== userId || currentRegister()?.sessions?.[0]?.id !== sessionId)
          throw Error("Register or workspace changed. Reopen the close form.");
        result = await api(
          `/v1/register-sessions/${encodeURIComponent(sessionId)}/close`,
          {
            method: "POST",
            body: JSON.stringify({
              closingCash: Number(v.get("cash")),
              notes: v.get("notes") || undefined,
            }),
          },
        );
        state.lastRegisterClose = result;
        break;
      }
      case "checkout-form": {
        const method = String(v.get("method"));
        const paid = Number(v.get("paid"));
        const total = totals().total;
        if (paid < total)
          throw Error("Amount received is below the estimated total.");
        if (method !== "CASH" && !String(v.get("providerRef") || "").trim())
          throw Error(
            "An external payment reference is required for non-cash payments.",
          );
        result = await api("/v1/sales", {
          method: "POST",
          body: JSON.stringify({
            locationId: currentRegister().locationId,
            registerId: state.selectedRegister,
            registerSessionId: currentRegister().sessions[0].id,
            clientReference: state.reference,
            customerId: v.get("customerId") || undefined,
            lines: state.cart.map((x) => ({
              productVariantId: x.id,
              quantity: x.quantity,
              discount: 0,
            })),
            payments: [
              {
                method,
                amount: paid,
                ...(method === "CASH"
                  ? {}
                  : { providerRef: String(v.get("providerRef")).trim() }),
              },
            ],
          }),
        });
        state.cart = [];
        state.reference = key();
        toast(`Sale ${result.number} completed · ${cash(result.total)}`);
        break;
      }
      default:
        return;
    }
    if(!formCurrent())return;
    document.querySelector("#dialog")?.close();
    document.querySelector("#dialog")?.remove();
    await load();
    if(!formCurrent())return;
    render();
    if (form.id !== "checkout-form") toast(form.id === "close-form" ? "Register closed" : "Saved successfully");
  } catch (err) {
    if(formCurrent())toast(err.message, true);
  } finally {
    if(formCurrent()){
      state.busy = false;
      if (button) button.disabled = false;
    }
  }
});
root.addEventListener("input", (event) => {
  if (event.target.id === "product-search") {
    state.search = event.target.value;
    const pos = event.target.selectionStart;
    render();
    const search = document.querySelector("#product-search");
    search?.focus();
    search?.setSelectionRange(pos, pos);
  }
});
root.addEventListener("change", async (event) => {
  if (event.target.id === "report-period") {
    state.reportPeriod = event.target.value;
    loadTrends();
    return;
  }
  if (event.target.id === "report-location") {
    state.reportLocation = event.target.value;
    loadTrends();
    return;
  }
  if (event.target.id === "report-metric") {
    state.reportMetric = event.target.value;
    render();
    return;
  }
  if (event.target.id === "register-select") {
    state.selectedRegister = event.target.value;
    state.cart = [];
    state.reference = key();
    try { state.offlineDevice = await getDevice(state.tenant, state.selectedRegister); }
    catch { state.offlineDevice = null; }
    render();
  }
  if (event.target.id === "return-line-select") {
    state.selectedReturnLine = event.target.value;
    openModal("return");
  }
});
root.addEventListener("click", async (event) => {
  const target = event.target.closest(
    "[data-page],[data-action],[data-modal],[data-add],[data-qty],[data-approve],[data-receive],[data-return],[data-order-action],[data-transfer-action],[data-transfer-allocate],[data-count-action]",
  );
  if (!target) return;
  if (target.dataset.page) {
    if (!Object.hasOwn(pagePermissions, target.dataset.page) || !can(pagePermissions[target.dataset.page])) return;
    nativeNavigationRevision++;
    const changed=state.page!==target.dataset.page||!!state.recordHint;
    state.page = target.dataset.page;
    state.recordHint=null;state.recordSales=[];rememberRecordHint(null,changed&&!!state.me&&!state.demo,true);
    state.search = "";
    render();
    if (state.page === "reports" && !state.demo) await loadTrends();
    document.querySelector("#main")?.focus();
    return;
  }
  if (target.dataset.modal) {
    openModal(target.dataset.modal);
    return;
  }
  if (target.dataset.receive) {
    state.selectedOrder = target.dataset.receive;
    openModal("receipt");
    return;
  }
  if (target.dataset.approve) {
    if (state.demo) return toast("Demo mode is read-only.", true);
    if (!confirm("Approve this purchase order?")) return;
    try {
      await api(
        `/v1/purchase-orders/${encodeURIComponent(target.dataset.approve)}/approve`,
        { method: "POST" },
      );
      await load();
      render();
      toast("Purchase order approved");
    } catch (err) {
      toast(err.message, true);
    }
    return;
  }
  if (target.dataset.transferAllocate) {
    if (state.demo) return toast("Demo mode is read-only.", true);
    const transfer = (state.data.transfers || []).find(x => x.id === target.dataset.transferAllocate);
    const line = transfer?.lines?.[0];
    if (!line) return toast("Transfer not found.", true);
    const locationId = encodeURIComponent(transfer.fromLocationId);
    const id = encodeURIComponent(line.productVariantId);
    try {
      state.selectedTransfer = transfer.id;
      if (line.productVariant?.product?.productType === "SERIALIZED") {
        const result = await api(`/v1/inventory/serials?locationId=${locationId}&productVariantId=${id}&status=AVAILABLE`);
        state.transferSerials = result.serials || [];
        state.transferLots = [];
      } else {
        const result = await api(`/v1/inventory/lots?locationId=${locationId}`);
        state.transferLots = (result.lots || []).filter(l => l.productVariantId === line.productVariantId);
        state.transferSerials = [];
      }
      openModal("allocate-transfer");
    } catch (err) { toast(err.message, true); }
    return;
  }
  if (target.dataset.transferAction) {
    if (state.demo) return toast("Demo mode is read-only.", true);
    const id = target.dataset.transfer;
    const action = target.dataset.transferAction;
    if (!confirm(`${action[0].toUpperCase() + action.slice(1)} this stock transfer?`)) return;
    try {
      await api(`/v1/transfers/${encodeURIComponent(id)}/${action}`, { method: "POST" });
      await load();
      render();
      toast(`Transfer ${action} completed`);
    } catch (err) {
      toast(err.message, true);
    }
    return;
  }
  if (target.dataset.countAction) {
    if (state.demo) return toast("Demo mode is read-only.", true);
    const id = target.dataset.count;
    const action = target.dataset.countAction;
    try {
      if (action === "count") {
        const detail = await api(`/v1/stock-counts/${encodeURIComponent(id)}`);
        state.selectedStockCount = id;
        state.data.activeStockCount = detail;
        state.selectedStockCountLine = detail.lines?.[0]?.id || "";
        openModal("stock-count-line");
      } else if (action === "complete") {
        if (!confirm("Post this count variance to inventory?")) return;
        await api(`/v1/stock-counts/${encodeURIComponent(id)}/complete`, { method: "POST" });
        await load();
        render();
        toast("Stock count completed and variance posted");
      }
    } catch (err) {
      toast(err.message, true);
    }
    return;
  }
  if (target.dataset.orderAction) {
    if (state.demo) return toast("Demo mode is read-only.", true);
    const id = target.dataset.commerceOrder;
    const action = target.dataset.orderAction;
    state.selectedCommerceOrder = id;
    if (action === "payment") {
      openModal("order-payment");
      return;
    }
    if (["complete","cancel"].includes(action) && !confirm(`${action === "complete" ? "Complete" : "Cancel"} this order?`)) return;
    try {
      await api(`/v1/orders/${encodeURIComponent(id)}/${action}`, { method: "POST" });
      await load();
      render();
      toast(`Order ${action === "accept" ? "accepted" : action === "send" ? "sent" : action === "complete" ? "completed" : "cancelled"}`);
    } catch (err) {
      toast(err.message, true);
    }
    return;
  }
  if (target.dataset.return) {
    state.selectedSale = target.dataset.return;
    const sale = (state.data.sales || []).find((row) => row.id === state.selectedSale);
    state.selectedReturnLine = sale?.lines?.[0]?.id || "";
    openModal("return");
    return;
  }
  if (target.dataset.add) {
    const id = target.dataset.add;
    const row = state.cart.find((x) => x.id === id);
    const variant = variants().find((x) => x.id === id);
    if (
      variant?.trackStock &&
      Math.max(Number(balance(id, currentRegister()?.locationId)?.available || 0),offlineAvailableFor(id)) <
        (row?.quantity || 0) + 1
    )
      return toast("Not enough stock available", true);
    if (row) row.quantity++;
    else state.cart.push({ id, quantity: 1 });
    state.reference = key();
    render();
    return;
  }
  if (target.dataset.qty) {
    const [id, delta] = target.dataset.qty.split(":");
    const row = state.cart.find((x) => x.id === id);
    if (!row) return;
    if (Number(delta) > 0) {
      const variant = variants().find((x) => x.id === id);
      if (
        variant?.trackStock &&
        Math.max(Number(balance(id, currentRegister()?.locationId)?.available || 0),offlineAvailableFor(id)) <
          row.quantity + 1
      )
        return toast("Not enough stock available", true);
    }
    row.quantity += Number(delta);
    state.cart = state.cart.filter((x) => x.quantity > 0);
    state.reference = key();
    render();
    return;
  }
  switch (target.dataset.action) {
    case "theme": {
      const theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
      document.documentElement.dataset.theme = theme;
      try { localStorage.setItem("v79-pos-theme", theme); } catch {}
      render();
      document.querySelector('[data-action="theme"]')?.focus();
      break;
    }
    case "demo":
      rememberRecordHint(null);
      clearWorkspaceData();
      state.demo = true;
      state.me = { roleKey: "OWNER", permissions: ["*"] };
      await load();
      render();
      break;
    case "signout": {
      const live=!state.demo;
      rememberRecordHint(null);
      clearWorkspaceData();
      renderUnauthenticated();
      if(live) await fetch('/auth/logout',{method:'POST',cache:'no-store'}).catch(()=>{});
      break;
    }
    case "backup-offline":
    case "restore-offline": {
      if(!state.me||state.demo||!can("sales.create")||state.busy)break;
      const backup=target.dataset.action==="backup-offline";
      const form=backup?"offline-backup-form":"offline-restore-form";
      const fields=backup?field("confirmPassphrase","Confirm recovery passphrase","password","","required minlength=16 maxlength=256 autocomplete=off"):
        '<label>Encrypted recovery file<input name="recoveryFile" type="file" accept=".json,application/json" required></label>';
      modal(backup?"Export encrypted cash recovery":"Restore encrypted cash recovery",
        field("passphrase","Recovery passphrase (at least 16 characters)","password","","required minlength=16 maxlength=256 autocomplete=off")+fields,
        form,backup?"Export encrypted file":"Restore pending sales");
      break;
    }
    case "refresh":
      try {
        await load();
        if (state.page === "reports" && !state.demo) await loadTrends();
        render();
        toast("Data refreshed");
      } catch (err) {
        toast(err.message, true);
      }
      break;
    case "report-refresh":
      await loadTrends();
      break;
    case "report-csv":
      try {
        await exportTrendsCsv();
      } catch (error) { toast(error.message, true); }
      break;
    case "report-print":
      if (!state.data.trends) return toast("Load the latest report before printing.", true);
      window.print();
      break;
    case "clear-cart":
      state.cart = [];
      state.reference = key();
      render();
      break;
    case "offline-checkout": {
      const sameWorkspace=verifiedScope(), registerId=state.selectedRegister, reference=state.reference;
      try{
        const device=await getDevice(state.tenant,registerId);
        if(!sameWorkspace()||state.selectedRegister!==registerId||state.reference!==reference)return;
        state.offlineDevice=device;
        if(!device?.snapshot||device.frozen)throw Error("Offline device is unavailable or frozen; reconnect.");
        // Refresh the shared reservation before showing the cash form. The
        // atomic queue operation still rechecks it when the receipt is saved.
        openModal("offline-checkout");
      }catch(error){if(sameWorkspace())toast(error.message,true);}
      break;
    }
    case "checkout":
    case "open-register":
    case "close-register":
      openModal(target.dataset.action);
      break;
    case "prepare-offline": {
      if(state.demo||!state.me||!can("sales.create")||state.busy)break;
      const register=currentRegister();
      if(!register?.sessions?.[0])break;
      if(!can("devices.manage")) {
        try{await prepareOfflineCash();}catch(error){toast(error.message,true);}
        break;
      }
      const term=state.search.trim().toLowerCase();
      const eligible=variants().filter(v=>v.trackStock&&!v.requiresExpiry&&!["SERIALIZED","LOT_TRACKED"].includes(v.product.productType)&&
        (!term||[v.product.name,v.name,v.sku].join(" ").toLowerCase().includes(term))).slice(0,100);
      const inputs=eligible.map(v=>field("allocation:"+v.id,v.sku+" · "+v.product.name+" (available "+String(balance(v.id,register.locationId)?.available??0)+")","number","","min=0 max=1000000 step=0.0001")).join("");
      modal("Allocate offline stock",'<div class="field wide notice">Enter only quantities physically set aside for this till. Other tills cannot sell this reserved stock. Existing active allocations are not increased; reconcile them before allocating again. Unlisted or blank quantities are not reserved. Search the catalogue first to narrow the first 100 eligible products.</div>'+inputs,
        "offline-allocation-form","Prepare offline cash");
      break;
    }
    case "reconcile-offline":
      try { await reconcileOfflineRegister(); }
      catch (error) { toast(error.message, true); }
      break;
    case "sync-offline":
      try { await syncOfflineCash(); }
      catch (error) { toast(error.message, true); }
      break;
    case "recalculate":
      try {
        await api("/v1/replenishment/recalculate", { method: "POST" });
        await load();
        render();
        toast("Recommendations recalculated");
      } catch (err) {
        toast(err.message, true);
      }
      break;
    case "draft-pos": {
      const ids = [...document.querySelectorAll(".reorder-check:checked")].map(
        (x) => x.value,
      );
      if (!ids.length)
        return toast(
          "Select at least one supplier-linked recommendation",
          true,
        );
      try {
        await api("/v1/replenishment/create-draft-pos", {
          method: "POST",
          body: JSON.stringify({ recommendationIds: ids }),
        });
        await load();
        render();
        toast("Draft purchase orders created");
      } catch (err) {
        toast(err.message, true);
      }
      break;
    }
  }
});
document.addEventListener("click", (event) => {
  if (event.target.closest("[data-action=close-dialog]")) {
    document.querySelector("#dialog")?.close();
    document.querySelector("#dialog")?.remove();
  }
});
