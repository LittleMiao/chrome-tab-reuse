export const defaults = {
  settingsVersion: 2,
  enabled: true,
  ignoreQueryHosts: [],
  ignoreQueryEverywhere: false,
  aliasRules: [],
  windowSeconds: 30,
  preferSameWindow: true,
  closeDuplicate: true,
  diagnosticsEnabled: false
};

export function validateSettings(input) {
  const settings = { ...defaults };
  for (const key of ["enabled", "ignoreQueryEverywhere", "preferSameWindow", "closeDuplicate", "diagnosticsEnabled"]) {
    if (input[key] !== undefined && typeof input[key] !== "boolean") throw new Error(`${key} 必须是开关值`);
    settings[key] = input[key] ?? defaults[key];
  }
  const seconds = input.windowSeconds ?? defaults.windowSeconds;
  if (!Number.isInteger(seconds) || seconds < 5 || seconds > 300) throw new Error("检查时长请填写 5 到 300 之间的整数");
  settings.windowSeconds = seconds;
  if (!Array.isArray(input.ignoreQueryHosts ?? [])) throw new Error("网站列表必须是数组");
  settings.ignoreQueryHosts = [...new Set((input.ignoreQueryHosts ?? []).map(host => {
    if (typeof host !== "string") throw new Error("网站请填写完整域名");
    const value = host.trim().toLowerCase();
    let url;
    try { url = new URL(`https://${value}`); } catch { throw new Error("网站请填写完整域名，不带路径和参数"); }
    if (!value || url.hostname !== value || url.port || url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
      throw new Error("网站请填写完整域名，不带协议、路径、端口和参数");
    }
    return value;
  }))];
  if (!Array.isArray(input.aliasRules ?? []) || (input.aliasRules ?? []).length > 30) throw new Error("路径对应规则最多 30 条");
  settings.aliasRules = (input.aliasRules ?? []).map((rule, index) => {
    const pair = {};
    for (const key of ["from", "to"]) {
      let url;
      try { url = new URL(rule?.[key]); } catch { throw new Error(`第 ${index + 1} 条路径规则请填写两个完整网址`); }
      if (!["https:", "http:"].includes(url.protocol) || url.search || url.hash || url.username || url.password) {
        throw new Error(`第 ${index + 1} 条路径规则只接受 HTTP / HTTPS 地址，不带参数、片段或账号密码`);
      }
      pair[key] = `${url.origin}${url.pathname.replace(/\/$/, "")}`;
    }
    if (pair.from === pair.to) throw new Error(`第 ${index + 1} 条规则的两个地址相同，无需设置`);
    return pair;
  });
  const sources = settings.aliasRules.map(rule => rule.from);
  if (new Set(sources).size !== sources.length) throw new Error("同一个来源路径只能对应一个标准路径");
  if (settings.aliasRules.some(rule => sources.some(source =>
    rule.to === source || rule.to.startsWith(`${source}/`) || source.startsWith(`${rule.to}/`)))) {
    throw new Error("对应规则相互重叠，请让右侧网址与所有左侧网址分开");
  }
  return settings;
}

export async function loadSettings() {
  const saved = await chrome.storage.local.get(null);
  if (saved.settingsVersion === defaults.settingsVersion) return validateSettings(saved);
  let privatePresets = {};
  try {
    const response = await fetch(chrome.runtime.getURL(".local/presets.json"));
    if (response.ok) privatePresets = await response.json();
  } catch {
    // Local presets are optional.
  }
  const settings = validateSettings({ ...defaults, ...privatePresets, ...saved });
  await chrome.storage.local.set(settings);
  return settings;
}

export function matchKey(raw, settings) {
  if (!raw) return null;
  try {
    let url = new URL(raw);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return null;
    const aliases = [...(settings.aliasRules ?? [])].sort((a, b) => b.from.length - a.from.length);
    for (const rule of aliases) {
      const from = new URL(rule.from);
      const prefix = from.pathname.replace(/\/$/, "");
      if (url.origin !== from.origin || !(url.pathname === prefix || url.pathname.startsWith(`${prefix}/`))) continue;
      const target = new URL(rule.to);
      target.pathname = target.pathname.replace(/\/$/, "") + url.pathname.slice(prefix.length);
      target.search = url.search;
      target.hash = url.hash;
      url = target;
      break;
    }
    return settings.ignoreQueryEverywhere ||
      settings.ignoreQueryHosts.includes(url.hostname)
      ? url.href.split("?")[0]
      : url.href;
  } catch {
    return null;
  }
}
