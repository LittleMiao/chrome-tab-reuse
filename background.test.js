import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { defaults, loadSettings, matchKey, validateSettings } from "./matching.js";

const exampleSettings = validateSettings({
  ignoreQueryHosts: ["checks.example.com"],
  aliasRules: [{ from: "https://app.example.com/portal/chat/", to: "https://app.example.com/chat/" }]
});

test("exact URLs, query rules and aliases preserve page boundaries", () => {
  assert.equal(matchKey("https://checks.example.com/checks?run=one#detail", exampleSettings), "https://checks.example.com/checks");
  assert.notEqual(matchKey("https://example.com/?q=one", exampleSettings), matchKey("https://example.com/?q=two", exampleSettings));
  const canonical = "https://app.example.com/chat/";
  const alias = "https://app.example.com/portal/chat/";
  for (const suffix of ["", "sample-session", "sample-session?workspace=personal#message"]) {
    assert.equal(matchKey(alias + suffix, exampleSettings), matchKey(canonical + suffix, exampleSettings));
  }
  assert.notEqual(matchKey(alias + "first", exampleSettings), matchKey(canonical + "second", exampleSettings));
  assert.notEqual(matchKey(alias + "?workspace=one", exampleSettings), matchKey(canonical + "?workspace=two", exampleSettings));
  assert.notEqual(matchKey(alias + "#one", exampleSettings), matchKey(canonical + "#two", exampleSettings));
  assert.notEqual(matchKey("https://app.example.com/portal/chatty/", exampleSettings), matchKey("https://app.example.com/chatty/", exampleSettings));
  assert.equal(matchKey("chrome://newtab/", defaults), null);
  assert.equal(matchKey("not a url", defaults), null);
  assert.equal(matchKey("https://user:password@example.com/", defaults), null);
});

test("validation rejects unsafe or ambiguous settings and prefers longer path rules", () => {
  for (const input of [
    { windowSeconds: 0 }, { windowSeconds: 301 }, { windowSeconds: 5.5 },
    { enabled: "yes" }, { ignoreQueryHosts: ["example.com/path"] },
    { ignoreQueryHosts: ["user@example.com"] },
    { aliasRules: [{ from: "https://example.com/a?q=one", to: "https://example.com/b" }] },
    { aliasRules: [{ from: "https://example.com/a", to: "https://example.com/a/" }] },
    { aliasRules: [{ from: "https://example.com/a", to: "https://example.com/b" }, { from: "https://example.com/b", to: "https://example.com/c" }] },
    { aliasRules: [{ from: "https://example.com/a/b", to: "https://example.com/a" }] },
    { aliasRules: [{ from: "https://example.com/a", to: "https://example.com/b" }, { from: "https://example.com/b/x", to: "https://example.com/c" }] }
  ]) assert.throws(() => validateSettings(input));
  assert.deepEqual(validateSettings({ ignoreQueryHosts: ["EXAMPLE.COM", "example.com"] }).ignoreQueryHosts, ["example.com"]);
  const config = validateSettings({ aliasRules: [
    { from: "https://example.com/portal", to: "https://example.com/pages" },
    { from: "https://example.com/portal/chat", to: "https://example.com/chat" }
  ] });
  assert.equal(matchKey("https://example.com/portal/chat/one?q=two", config), "https://example.com/chat/one?q=two");
  const normalized = matchKey("https://example.com/portal/chat/one?q=two", config);
  assert.equal(matchKey(normalized, config), normalized);
});

test("one-time migration preserves saved choices and optional local presets", async () => {
  const originalFetch = globalThis.fetch;
  let saved = { enabled: false, windowSeconds: 60 };
  let requests = 0;
  globalThis.chrome = {
    storage: { local: { get: async () => saved, set: async values => { saved = values; } } },
    runtime: { getURL: path => `chrome-extension://example/${path}` }
  };
  globalThis.fetch = async url => {
    assert.equal(url, "chrome-extension://example/.local/presets.json");
    requests++;
    return { ok: true, json: async () => exampleSettings };
  };
  try {
    const migrated = await loadSettings();
    assert.equal(migrated.enabled, false);
    assert.equal(migrated.windowSeconds, 60);
    assert.deepEqual(migrated.aliasRules, exampleSettings.aliasRules);
    await loadSettings();
    assert.equal(requests, 1);
    saved = {};
    globalThis.fetch = async () => ({ ok: false });
    assert.deepEqual(await loadSettings(), defaults);
  } finally {
    delete globalThis.chrome;
    globalThis.fetch = originalFetch;
  }
});

async function harness(overrides = {}) {
  const listeners = {};
  const session = {};
  const settings = validateSettings({ ...exampleSettings, diagnosticsEnabled: true, ...overrides });
  const tabs = new Map();
  const removed = [];
  const activated = [];
  const state = { focusError: null, diagnosticsGate: null };
  globalThis.chrome = {
    storage: {
      session: {
        get: async key => {
          if (key === "diagnostics" && state.diagnosticsGate) await state.diagnosticsGate;
          return { [key]: session[key] };
        },
        set: async values => Object.assign(session, values),
        remove: async key => { delete session[key]; }
      },
      local: { get: async () => settings, set: async values => Object.assign(settings, values) }
    },
    tabs: {
      onCreated: { addListener: callback => { listeners.created = callback; } },
      onUpdated: { addListener: callback => { listeners.updated = callback; } },
      onRemoved: { addListener: callback => { listeners.removed = callback; } },
      get: async id => {
        if (!tabs.has(id)) throw new Error("No tab");
        return tabs.get(id);
      },
      query: async () => [...tabs.values()],
      update: async id => { activated.push(id); },
      remove: async id => { removed.push(id); tabs.delete(id); }
    },
    windows: { update: async () => { if (state.focusError) throw state.focusError; } },
    action: { onClicked: { addListener() {} } },
    runtime: {
      id: "test-extension",
      onMessage: { addListener: callback => { listeners.message = callback; } },
      sendMessage: message => new Promise(resolve => listeners.message(message, { id: "test-extension" }, resolve)),
      getURL: path => `chrome-extension://test-extension/${path}`,
      openOptionsPage() {}
    }
  };
  await import(`./background.js?test=${randomUUID()}`);
  const add = (id, url, extra = {}) => {
    const tab = { id, url, windowId: 1, incognito: false, ...extra };
    tabs.set(id, tab);
    return tab;
  };
  const drain = () => new Promise(resolve => setImmediate(resolve));
  return { listeners, session, settings, tabs, removed, activated, state, add, drain };
}

test("new exact duplicates close, old navigation and private tabs stay untouched", async () => {
  const h = await harness();
  const base = "https://checks.example.com/checks";
  h.add(1, `${base}?run=old`);
  h.listeners.updated(1, { url: `${base}?run=new` });
  await h.drain();
  assert.deepEqual(h.removed, []);
  h.listeners.created(h.add(2, `${base}?run=new`));
  await h.drain();
  assert.deepEqual(h.removed, [2]);
  h.listeners.created(h.add(3, `${base}?run=private`, { incognito: true }));
  await h.drain();
  assert.ok(h.tabs.has(3));
  h.listeners.created(h.add(4, "https://example.com/first?q=one"));
  h.listeners.created(h.add(5, "https://example.com/first?q=two"));
  await h.drain();
  assert.ok(h.tabs.has(4) && h.tabs.has(5));
});

test("blank completion and late same-page updates still merge aliases", async () => {
  const h = await harness();
  const canonical = "https://app.example.com/chat/sample-session?workspace=personal";
  const alias = "https://app.example.com/portal/chat/sample-session";
  h.add(1, canonical);
  for (const [id, initial] of [[2, "about:blank"], [3, "chrome://newtab/"]]) {
    h.listeners.created(h.add(id, initial));
    await h.drain();
    h.listeners.updated(id, { status: "complete" }, h.tabs.get(id));
    await h.drain();
    h.add(id, `${alias}?workspace=personal`);
    h.listeners.updated(id, { url: h.tabs.get(id).url }, h.tabs.get(id));
    await h.drain();
    assert.equal(h.removed.at(-1), id);
  }
  h.listeners.created(h.add(4, `${alias}?workspace=initial`));
  await h.drain();
  for (let index = 0; index < 2; index++) {
    h.listeners.updated(4, { status: "complete" }, h.tabs.get(4));
    await h.drain();
  }
  h.add(4, `${alias}?workspace=personal`);
  h.listeners.updated(4, { url: h.tabs.get(4).url }, h.tabs.get(4));
  await h.drain();
  assert.equal(h.removed.at(-1), 4);
  assert.equal(h.activated.at(-1), 1);
});

test("leaving the initial page or exceeding configured time stops checks", async () => {
  const h = await harness({ windowSeconds: 90 });
  h.add(1, "https://example.com/existing");
  h.listeners.created(h.add(2, "https://example.com/initial"));
  await h.drain();
  h.listeners.updated(2, { status: "complete" }, h.tabs.get(2));
  await h.drain();
  h.add(2, "https://example.com/existing");
  h.listeners.updated(2, { url: h.tabs.get(2).url }, h.tabs.get(2));
  await h.drain();
  assert.ok(h.tabs.has(2));
  assert.equal(h.session["newTab:2"], undefined);
  h.listeners.created(h.add(3, "about:blank"));
  await h.drain();
  h.session["newTab:3"].createdAt = Date.now() - 91000;
  h.add(3, "https://example.com/existing");
  h.listeners.updated(3, { url: h.tabs.get(3).url }, h.tabs.get(3));
  await h.drain();
  assert.ok(h.tabs.has(3));
  assert.match(h.session.diagnostics.at(-1), /超过 90 秒/);
});

test("window preference and keeping the duplicate follow saved switches", async () => {
  const h = await harness({ closeDuplicate: false, preferSameWindow: false });
  h.add(1, "https://example.com/same", { windowId: 2 });
  h.add(2, "https://example.com/same");
  h.listeners.created(h.add(3, "https://example.com/same"));
  await h.drain();
  assert.equal(h.activated.at(-1), 1);
  assert.ok(h.tabs.has(3));
  assert.equal(h.session["newTab:3"], undefined);
  h.settings.closeDuplicate = true;
  h.settings.preferSameWindow = true;
  h.listeners.created(h.add(4, "", { pendingUrl: "https://example.com/same" }));
  await h.drain();
  assert.equal(h.activated.at(-1), 2);
  assert.equal(h.removed.at(-1), 4);
  h.settings.enabled = false;
  h.listeners.created(h.add(5, "https://example.com/same"));
  await h.drain();
  assert.ok(h.tabs.has(5));
});

test("diagnostics are bounded, opt-in and redact URLs and long identifiers", async () => {
  const h = await harness();
  const address = "https://example.com/private/sample-session?secret=sample-value";
  h.add(1, address);
  h.state.focusError = new Error(`Cannot focus 123456789 HTTPS://example.com/private/sample-session?secret=sample-value`);
  h.listeners.created(h.add(2, address));
  await h.drain();
  assert.ok(h.tabs.has(2));
  assert.match(h.session.diagnostics.at(-1), /错误详情未记录/);
  assert.ok(h.session.diagnostics.every(entry => !entry.includes("sample-session") && !entry.includes("sample-value") && !entry.includes("123456789")));
  h.state.focusError = new Error("网站请填写完整域名\nHTTPS://example.com/private?token=sample-value");
  h.listeners.created(h.add(3, address));
  await h.drain();
  assert.ok(h.session.diagnostics.every(entry => !entry.includes("sample-value") && !entry.includes("example.com")));
  for (let index = 0; index < 35; index++) h.listeners.updated(999, { url: address });
  await h.drain();
  assert.equal(h.session.diagnostics.length, 30);
  h.settings.diagnosticsEnabled = false;
  delete h.session.diagnostics;
  h.listeners.updated(999, { url: address });
  await h.drain();
  assert.equal(h.session.diagnostics, undefined);
});

test("configuration messages serialize migration and later saves", async () => {
  const h = await harness();
  const originalFetch = globalThis.fetch;
  delete h.settings.settingsVersion;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    await gate;
    return { ok: false };
  };
  try {
    const first = chrome.runtime.sendMessage({ type: "settings:get" });
    const second = chrome.runtime.sendMessage({ type: "settings:get" });
    const save = chrome.runtime.sendMessage({ type: "settings:save", settings: { ...exampleSettings, enabled: false, windowSeconds: 90 } });
    await h.drain();
    release();
    assert.equal((await first).ok, true);
    assert.equal((await second).ok, true);
    assert.equal((await save).ok, true);
    assert.equal(requests, 1);
    assert.equal(h.settings.enabled, false);
    assert.equal(h.settings.windowSeconds, 90);
  } finally { globalThis.fetch = originalFetch; }
});

test("disabling diagnostics waits for pending records and clears them afterwards", async () => {
  const h = await harness();
  let release;
  h.state.diagnosticsGate = new Promise(resolve => { release = resolve; });
  h.listeners.updated(999, { url: "https://example.com/" });
  await h.drain();
  const save = chrome.runtime.sendMessage({ type: "settings:save", settings: { ...h.settings, diagnosticsEnabled: false } });
  release();
  assert.equal((await save).ok, true);
  assert.equal(h.session.diagnostics, undefined);
});
