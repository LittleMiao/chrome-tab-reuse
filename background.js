import { loadSettings, matchKey, validateSettings } from "./matching.js";

let queue = Promise.resolve();

async function checkNewTab(tabId, completedUrl) {
  const key = `newTab:${tabId}`;
  const session = await chrome.storage.session.get(key);
  if (!session[key]) return "未检查：没有新建记录（旧标签页、记录已结束或新建事件未收到）";
  const entry = session[key];
  const createdAt = typeof entry === "number" ? entry : entry.createdAt;
  const settings = await loadSettings();
  if (Date.now() - createdAt > settings.windowSeconds * 1000) {
    await chrome.storage.session.remove(key);
    return `未检查：新建记录已超过 ${settings.windowSeconds} 秒`;
  }
  if (!settings.enabled) return "未检查：标签页复用未启用";
  const source = await chrome.tabs.get(tabId);
  const sourceUrl = source.pendingUrl || source.url;
  const completedPath = completedUrl && matchKey(completedUrl.split(/[?#]/)[0], settings);
  const loadedPath = entry.loadedPath || completedPath;
  if (loadedPath && matchKey(sourceUrl?.split(/[?#]/)[0], settings) !== loadedPath) {
    await chrome.storage.session.remove(key);
    return "停止检查：已离开首次加载的页面";
  }
  if (completedPath && !entry.loadedPath) {
    await chrome.storage.session.set({ [key]: { createdAt, loadedPath } });
  }
  const sourceKey = matchKey(sourceUrl, settings);
  if (!sourceKey) return "等待实际网址：当前是空白页或非 HTTP / HTTPS 页面";
  const tabs = await chrome.tabs.query({ windowType: "normal" });
  const target = tabs
    .filter(tab => tab.id < tabId && tab.incognito === source.incognito &&
      matchKey(tab.pendingUrl || tab.url, settings) === sourceKey)
    .sort((a, b) => (settings.preferSameWindow ? Number(b.windowId === source.windowId) -
      Number(a.windowId === source.windowId) : 0) || a.id - b.id)[0];
  if (!target) {
    const pathSettings = { ...settings, ignoreQueryEverywhere: true };
    const pathKey = matchKey(source.pendingUrl || source.url, pathSettings);
    const samePath = tabs.filter(tab => tab.id !== tabId &&
      tab.incognito === source.incognito &&
      matchKey(tab.pendingUrl || tab.url, pathSettings) === pathKey).length;
    return `未匹配：普通窗口共 ${tabs.length} 个标签页，同路径 ${samePath} 个（可能参数不同或候选标签页较新）`;
  }
  const freshSource = await chrome.tabs.get(tabId);
  const freshTarget = await chrome.tabs.get(target.id);
  if (matchKey(freshSource.pendingUrl || freshSource.url, settings) !== sourceKey ||
      matchKey(freshTarget.pendingUrl || freshTarget.url, settings) !== sourceKey) {
    return "未合并：检查期间网址发生变化";
  }
  await chrome.tabs.update(target.id, { active: true });
  await chrome.windows.update(target.windowId, { focused: true });
  if (settings.closeDuplicate) await chrome.tabs.remove(tabId);
  await chrome.storage.session.remove(key);
  return settings.closeDuplicate ? "已合并到原标签页" : "已切换到原标签页，保留新标签页";
}

async function record(message) {
  try {
    if (!(await loadSettings()).diagnosticsEnabled) return;
    const { diagnostics = [] } = await chrome.storage.session.get("diagnostics");
    await chrome.storage.session.set({
      diagnostics: [...diagnostics, `${new Date().toLocaleTimeString("zh-CN")} ${message}`].slice(-30)
    });
  } catch (error) {
    console.warn("已有页面优先：诊断记录失败", safeError(error));
  }
}

function safeError(error) {
  const message = String(error?.message ?? "");
  if ([
    "检查时长请填写 5 到 300 之间的整数", "网站列表必须是数组",
    "网站请填写完整域名", "网站请填写完整域名，不带路径和参数",
    "网站请填写完整域名，不带协议、路径、端口和参数", "路径对应规则最多 30 条",
    "同一个来源路径只能对应一个标准路径", "对应规则相互重叠，请让右侧网址与所有左侧网址分开"
  ].includes(message)) return message;
  if (/^第 ([1-9]|[12]\d|30) 条(路径规则请填写两个完整网址|路径规则只接受 HTTP \/ HTTPS 地址，不带参数、片段或账号密码|规则的两个地址相同，无需设置)$/.test(message)) return message.trimEnd();
  if (/^(enabled|ignoreQueryEverywhere|preferSameWindow|closeDuplicate|diagnosticsEnabled) 必须是开关值$/.test(message)) return message;
  if (/^No (tab|window)( with id:?\s*\d+)?\.?$/i.test(message)) return "目标标签页或窗口已关闭";
  if (message === "Cannot focus") return "无法激活目标窗口";
  return "操作未完成，错误详情未记录，以免保存私人信息";
}

function enqueue(label, operation, reply) {
  queue = queue.then(async () => {
    const result = await operation();
    if (label && result) await record(`${label}：${result}`);
    reply?.({ ok: true, result });
  }).catch(async error => {
    const reason = safeError(error);
    console.warn("已有页面优先：本次未合并标签页", reason);
    if (label) await record(`${label}：Chrome 操作失败：${reason}`);
    reply?.({ ok: false, error: reason });
  });
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id ||
      !["settings:get", "settings:save", "diagnostics:get", "diagnostics:clear"].includes(message?.type)) return;
  enqueue(null, async () => {
    if (message.type === "settings:get") return loadSettings();
    if (message.type === "settings:save") {
      await loadSettings();
      const config = validateSettings(message.settings);
      await chrome.storage.local.set(config);
      let warning;
      if (!config.diagnosticsEnabled) {
        try { await chrome.storage.session.remove("diagnostics"); }
        catch { warning = "设置已保存，但旧运行记录未能清空，请点击“清空记录”重试"; }
      }
      return { settings: config, warning };
    }
    if (message.type === "diagnostics:clear") {
      await chrome.storage.session.remove("diagnostics");
      return [];
    }
    const { diagnostics = [] } = await chrome.storage.session.get("diagnostics");
    return diagnostics;
  }, reply);
  return true;
});

chrome.tabs.onCreated.addListener(tab => {
  enqueue("新建标签页", async () => {
    await chrome.storage.session.set({ [`newTab:${tab.id}`]: { createdAt: Date.now() } });
    return checkNewTab(tab.id);
  });
});

chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (change.url || change.status === "complete") {
    enqueue(`标签页${change.url ? "网址更新" : "加载完成"}`, async () => {
      return checkNewTab(tabId,
        change.status === "complete" && !tab?.pendingUrl ? tab?.url : undefined);
    });
  }
});

chrome.tabs.onRemoved.addListener(tabId => {
  enqueue("关闭标签页", () => chrome.storage.session.remove(`newTab:${tabId}`));
});

chrome.action.onClicked.addListener(() => chrome.runtime.openOptionsPage());
