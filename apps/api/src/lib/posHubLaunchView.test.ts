import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("../../public/app.js", import.meta.url), "utf8");
const helpers = source.slice(source.indexOf('const hubLaunchSessionKey ='), source.indexOf("function renderLogin()"));
const start = source.indexOf('const hubOrigin = "https://hub.v79sl.com";');
const end = source.indexOf('document.addEventListener("submit"', start);
const bootstrap = source.slice(start, end);
if (!helpers.includes("markHubLaunch") || !bootstrap.includes("connectCookie")) throw Error("POS auth bootstrap missing");

type Setup = { hash?: string; marked?: boolean; hasSession?: boolean; exchangeOk?: boolean; opener?: boolean; recordId?: string; savedHint?: unknown; userId?: string; permissions?: string[] };
function startPos(config: Setup = {}) {
  const calls: string[] = [];
  const root = { innerHTML: "" };
  const store = new Map<string, string>(config.marked ? [["v79-pos-hub-launched", "1"]] : []);
  const history = {
    state: config.savedHint ? {v79PosRecordHint:config.savedHint} : null as any,
    url: "/",
    replaceState(state: any, _unused: string, url?: string) {
      this.state = state;
      if (url) this.url = url;
    },
  };
  const location = { hash: config.hash ?? "", pathname: "/", search: "" };
  const state = { token: "", demo: false, me: null, tenant: "",recordHint:null,page:"overview",cart:[],busy:false,recordSales:[],search:"" };
  const opener = config.opener ? { postMessage() {} } : null;
  const handlers: Record<string, (event: any) => void> = {};
  let activeSession = config.hasSession ?? false;
  const context = {
    root, state, location, history, URLSearchParams, workspaceGeneration:0,
    clearWorkspaceData(){state.recordHint=null;state.page="overview";state.me=null;state.tenant="";},
    document:{querySelector(){return null;}},
    pagePermissions:{overview:"reports.read",products:"catalogue.read",sales:"sales.read"},
    visibleTabs(){return [["overview"],["products"],["sales"]];},
    verifiedScope(){const me=state.me,tenant=state.tenant;return ()=>state.me===me||state.tenant===tenant&&!!state.me;},
    async loadTrends(){},
    can(permission:string){return (config.permissions??["catalogue.read","sales.read"]).includes(permission);},
    sessionStorage: {
      setItem(key: string, value: string) { store.set(key, value); },
      getItem(key: string) { return store.get(key) ?? null; },
    },
    window: {
      opener,
      addEventListener(type: string, callback: (event: any) => void) { handlers[type] = callback; },
    },
    renderLogin() { calls.push("login"); },
    renderConnecting() { calls.push("connecting"); },
    render() { calls.push("dashboard"); },
    toast() {},
    async load() {},
    async api(path: string) {
      if (path !== "/v1/me") throw Error("Unexpected API path");
      if (!activeSession) throw Error("Session expired");
      return { tenantId: "isolated-tenant", userId:config.userId||"cashier-a",roleKey: "MANAGER" };
    },
    async fetch() {
      if (config.exchangeOk === false) return { ok: false, async json() { return { error: "Invalid token" }; } };
      activeSession = true;
      return { ok: true, async json(){return {recordId:config.recordId};} };
    },
  };
  runInNewContext(helpers + "\n" + bootstrap, context);
  return { calls, root, history, store, opener, handlers,state };
}
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("POS Hub launch versus direct visitor", () => {
  it("Hub launch succeeds without displaying direct-login panel", async () => {
    const pos = startPos({ hash: "#ticket=synthetic-ticket" });
    await settle();
    expect(pos.calls).toContain("dashboard");
    expect(pos.calls).not.toContain("login");
    expect(pos.history.state?.v79PosHubLaunched).toBe(true);
    expect(pos.store.get("v79-pos-hub-launched")).toBe("1");
    expect(pos.history.url).toBe("/");
  });
  it("Expired Hub launch shows reconnect, never direct-login panel", async () => {
    const pos = startPos({ hash: "#ticket=expired", exchangeOk: false });
    await settle();
    expect(pos.root.innerHTML).toContain("Reconnect through V79 Hub");
    expect(pos.root.innerHTML).toContain("Return to V79 Hub");
    expect(pos.calls).not.toContain("login");
  });
  it("Refreshed Hub tab with expired POS cookie shows reconnect", async () => {
    const pos = startPos({ marked: true, hasSession: false });
    await settle();
    expect(pos.root.innerHTML).toContain("Reconnect through V79 Hub");
    expect(pos.calls).not.toContain("login");
  });
  it("Direct visitor without POS session sees the Hub-managed access page", async () => {
    const pos = startPos({ hasSession: false });
    await settle();
    expect(pos.calls).toContain("login");
    expect(pos.root.innerHTML).not.toContain("Reconnect through V79 Hub");
  });
  it("Direct visitor with an existing POS session goes straight to dashboard", async () => {
    const pos = startPos({ hasSession: true });
    await settle();
    expect(pos.calls).toContain("dashboard");
    expect(pos.calls).not.toContain("login");
  });
  it("Hub popup session failure cannot reveal direct-login panel", async () => {
    const pos = startPos({ opener: true, hasSession: false, exchangeOk: false });
    await settle();
    expect(pos.calls).not.toContain("login");
    pos.handlers.message({
      origin: "https://hub.v79sl.com",
      source: pos.opener,
      data: { type: "v79-pos-auth", accessToken: "synthetic", tenantId: "synthetic" },
    });
    await settle();
    expect(pos.root.innerHTML).toContain("Reconnect through V79 Hub");
    expect(pos.calls).not.toContain("login");
  });
});

it("restores record hint only under exact verified cashier and workspace",async()=>{
  const hint={tenantId:"isolated-tenant",userId:"cashier-a",type:"sale",id:"sale-123"};
  const pos=startPos({hasSession:true,marked:true,savedHint:hint});
  await settle();expect(pos.state.page).toBe("sales");expect(pos.state.recordHint).toEqual({type:"sale",id:"sale-123"});
  const other=startPos({hasSession:true,marked:true,savedHint:hint,userId:"cashier-b"});
  await settle();expect(other.state.page).toBe("overview");expect(other.history.state.v79PosRecordHint).toBeUndefined();
});
it("new launch replaces rather than reuses prior record hint",async()=>{
  const pos=startPos({hash:"#ticket=synthetic-ticket",recordId:"product:variant-1",savedHint:{tenantId:"isolated-tenant",userId:"cashier-a",type:"sale",id:"old"}});
  await settle();expect(pos.state.recordHint).toEqual({type:"product",id:"variant-1"});expect(pos.history.state.v79PosRecordHint.id).toBe("variant-1");
});

it("reopens a native scoped record locator only after verified session and permission",async()=>{
 const hash="#record=sale%3Asale-123&workspace=isolated-tenant";
 const allowed=startPos({hash,hasSession:true});await settle();
 expect(allowed.state.recordHint).toEqual({type:"sale",id:"sale-123"});
 expect(allowed.history.url).toContain("workspace=isolated-tenant");
 const wrong=startPos({hash:"#record=sale%3Asale-123&workspace=other-tenant",hasSession:true});await settle();
 expect(wrong.state.recordHint).toBeNull();expect(wrong.history.url).toBe("/");
 const denied=startPos({hash,hasSession:true,permissions:["catalogue.read"]});await settle();
 expect(denied.state.recordHint).toBeNull();
 const expired=startPos({hash,hasSession:false});await settle();
 expect(expired.state.recordHint).toBeNull();expect(expired.history.url).toBe("/");
});

it("restores an authorised history entry and rejects another workspace's entry",async()=>{
 const pos=startPos({hasSession:true});await settle();
 pos.history.state={v79PosNativePage:{tenantId:"isolated-tenant",userId:"cashier-a",page:"sales"},v79PosRecordHint:{tenantId:"isolated-tenant",userId:"cashier-a",type:"sale",id:"sale-123"}};
 pos.handlers.popstate({});await settle();
 expect(pos.state.page).toBe("sales");expect(pos.state.recordHint).toEqual({type:"sale",id:"sale-123"});
 pos.history.state={v79PosNativePage:{tenantId:"other-tenant",userId:"cashier-a",page:"sales"},v79PosRecordHint:{tenantId:"other-tenant",userId:"cashier-a",type:"sale",id:"foreign"}};
 pos.handlers.popstate({});await settle();
 expect(pos.state.page).toBe("overview");expect(pos.state.recordHint).toBeNull();
});
