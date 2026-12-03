import { matchKey, validateSettings } from "./matching.js";

async function request(type, settings) {
  const response = await chrome.runtime.sendMessage({ type, settings });
  if (!response?.ok) throw new Error(response?.error ?? "扩展没有返回结果，请重新加载扩展后重试");
  return response.result;
}

const form = document.querySelector("#settings");
const status = document.querySelector("#status");
const domainList = document.querySelector("#domains");
const aliasList = document.querySelector("#aliases");
const settings = await request("settings:get");
let domains = [...settings.ignoreQueryHosts];
let revision = 0;
let saving = false;

function notify(message, error = false) {
  status.textContent = message;
  status.dataset.error = String(error);
}

function markChanged() {
  revision++;
  notify("有未保存的修改");
}

function renderDomains() {
  domainList.replaceChildren();
  if (!domains.length) {
    const empty = document.createElement("span");
    empty.className = "empty";
    empty.textContent = "还没加网站。只填域名，比如 docs.example.com。";
    domainList.append(empty);
  }
  for (const domain of domains) {
    const chip = document.createElement("span");
    chip.className = "chip";
    const label = document.createElement("code");
    label.textContent = domain;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "×";
    remove.setAttribute("aria-label", `移除 ${domain}`);
    remove.addEventListener("click", () => {
      domains = domains.filter(value => value !== domain);
      renderDomains();
      markChanged();
    });
    chip.append(label, remove);
    domainList.append(chip);
  }
}

function addAlias(rule = { from: "", to: "" }) {
  aliasList.querySelector(".empty")?.remove();
  const row = document.querySelector("#alias-template").content.firstElementChild.cloneNode(true);
  row.querySelector(".alias-from").value = rule.from;
  row.querySelector(".alias-to").value = rule.to;
  row.querySelector(".remove-alias").addEventListener("click", () => {
    row.remove();
    if (!aliasList.children.length) aliasList.innerHTML = '<p class="empty">还没加规则。地址一样，照样能匹配。</p>';
    markChanged();
  });
  aliasList.append(row);
}

function draft() {
  const mode = document.querySelector("#query-mode").value;
  return validateSettings({
    enabled: document.querySelector("#enabled").checked,
    ignoreQueryEverywhere: mode === "all",
    ignoreQueryHosts: mode === "exact" ? [] : domains,
    aliasRules: [...aliasList.querySelectorAll(".rule")].map(row => ({
      from: row.querySelector(".alias-from").value,
      to: row.querySelector(".alias-to").value
    })),
    windowSeconds: Number(document.querySelector("#window-seconds").value),
    closeDuplicate: document.querySelector("#close-duplicate").checked,
    preferSameWindow: document.querySelector("#prefer-window").checked,
    diagnosticsEnabled: document.querySelector("#diagnostics-enabled").checked
  });
}

function updateQueryMode() {
  const mode = document.querySelector("#query-mode").value;
  document.querySelector("#domain-editor").hidden = mode !== "sites";
  document.querySelector("#query-warning").hidden = mode !== "all";
}

for (const [selector, key] of [["#enabled", "enabled"], ["#close-duplicate", "closeDuplicate"], ["#prefer-window", "preferSameWindow"], ["#diagnostics-enabled", "diagnosticsEnabled"]]) {
  document.querySelector(selector).checked = settings[key];
}
document.querySelector("#window-seconds").value = settings.windowSeconds;
document.querySelector("#query-mode").value = settings.ignoreQueryEverywhere ? "all" : domains.length ? "sites" : "exact";
document.querySelector("#version").textContent = `v${chrome.runtime.getManifest().version}`;
renderDomains();
for (const rule of settings.aliasRules) addAlias(rule);
if (!settings.aliasRules.length) aliasList.innerHTML = '<p class="empty">还没加规则。地址一样，照样能匹配。</p>';
updateQueryMode();
form.addEventListener("input", markChanged);
document.querySelector("#query-mode").addEventListener("change", updateQueryMode);
document.querySelector("#add-alias").addEventListener("click", () => { addAlias(); markChanged(); });

document.querySelector("#add-domain").addEventListener("click", () => {
  try {
    const input = document.querySelector("#domain-input");
    domains = validateSettings({ ignoreQueryHosts: [...domains, input.value] }).ignoreQueryHosts;
    input.value = "";
    renderDomains();
    markChanged();
  } catch (error) { notify(error.message, true); }
});
document.querySelector("#domain-input").addEventListener("keydown", event => {
  if (event.key === "Enter") {
    event.preventDefault();
    document.querySelector("#add-domain").click();
  }
});

document.querySelector("#compare").addEventListener("click", () => {
  const result = document.querySelector("#preview-result");
  result.replaceChildren();
  try {
    const config = draft();
    const left = matchKey(document.querySelector("#preview-from").value.trim(), config);
    const right = matchKey(document.querySelector("#preview-to").value.trim(), config);
    if (!left || !right) throw new Error("请填写两个完整的 HTTP / HTTPS 地址，不含账号密码");
    const title = document.createElement("strong");
    title.textContent = left === right ? "网址匹配：会被视为重复页面" : "网址不匹配：会被视为两个页面";
    result.dataset.tone = left === right ? "success" : "neutral";
    const keys = document.createElement("div");
    keys.className = "keys";
    for (const key of [left, right]) {
      const code = document.createElement("code");
      code.textContent = key;
      keys.append(code);
    }
    result.append(title, keys);
    if (!config.enabled) {
      const note = document.createElement("p");
      note.textContent = "自动切换功能已关闭。这里只比较网址，实际不会切换标签页。";
      result.append(note);
    }
  } catch (error) {
    result.dataset.tone = "error";
    result.textContent = error.message;
  }
});

async function refreshDiagnostics() {
  try {
    const diagnostics = await request("diagnostics:get");
    document.querySelector("#diagnostics").value = diagnostics.join("\n") || "还没有记录。开诊断并保存，再点一次链接，然后刷新记录。";
  } catch (error) { document.querySelector("#diagnostics").value = `读取失败：${error.message}`; }
}
document.querySelector("#refresh-diagnostics").addEventListener("click", refreshDiagnostics);
document.querySelector("#clear-diagnostics").addEventListener("click", async () => {
  try {
    await request("diagnostics:clear");
    await refreshDiagnostics();
  } catch (error) { notify(`未清空：${error.message}`, true); }
});
await refreshDiagnostics();

form.addEventListener("submit", async event => {
  event.preventDefault();
  if (saving) return;
  const button = form.querySelector("button[type=submit]");
  try {
    const config = draft();
    const savedRevision = revision;
    saving = true;
    button.disabled = true;
    const { warning } = await request("settings:save", config);
    await refreshDiagnostics();
    notify(warning ?? (revision === savedRevision ? "已保存" : "上次提交已保存，当前修改还未保存"), Boolean(warning));
  } catch (error) { notify(`未保存：${error.message}`, true); }
  finally {
    saving = false;
    button.disabled = false;
  }
});
