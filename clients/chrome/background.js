// Talks to `one chrome-host` on this computer, and to nothing else. That program seals and signs a login, and sends it on.

const BRIDGE = "com.theoneapp.chrome_bridge";
// Ends of addresses such as .com.au, below which anyone can have a site. No cookie can be for all of one.
const SHARED = new Set(["com", "co", "org", "net", "edu", "gov"]);

/** Sends one message to the host and gives its answer. */
function ask(message) {
  return new Promise((resolve, reject) => {
    const port = chrome.runtime.connectNative(BRIDGE);
    port.onMessage.addListener((answer) => {
      port.disconnect();
      if (answer.ok) resolve(answer);
      else reject(new Error(answer.error));
    });
    port.onDisconnect.addListener(() => {
      const why = chrome.runtime.lastError?.message ?? "";
      reject(new Error(/not found|forbidden/.test(why) ? "Run `one chrome-install` on this computer first" : `one chrome-host stopped. ${why}`));
    });
    port.postMessage(message);
  });
}

/** `host` and the domains above it that can have cookies for it. */
function domainsOf(host) {
  const labels = host.split(".");
  const isShared = labels.length > 2 && labels.at(-1).length === 2 && SHARED.has(labels.at(-2));
  return labels.slice(0, isShared ? -2 : -1).map((_, i) => labels.slice(i).join("."));
}

/** Whether Chrome would send this cookie to `host`. */
function isFor(host, cookie) {
  const domain = cookie.domain.replace(/^\./, "");
  return domain === host || (!cookie.hostOnly && host.endsWith(`.${domain}`));
}

async function capture({ mode, tabId, host, taskId }, allowed) {
  if (!(await allowed)) throw new Error(`Chrome wasn't allowed to read the cookies of ${host}`);
  // The tab may show another site by now.
  const tab = await chrome.tabs.get(tabId);
  const url = new URL(tab.url ?? "about:blank");
  if (url.hostname !== host) throw new Error(`${host} isn't open any more`);
  // An incognito window has cookies of its own.
  const stores = await chrome.cookies.getAllCookieStores();
  const storeId = stores.find((s) => s.tabIds.includes(tabId))?.id;
  const found = await chrome.cookies.getAll({ domain: domainsOf(host).at(-1), storeId });
  const cookies = found.filter((c) => isFor(host, c));
  await ask({ type: "capture", mode, site: host, url: url.origin, task_id: taskId, cookies });
}

/** Does it all here, since Chrome closes the popup when it asks for access to the site. */
async function signIn(message) {
  const origins = domainsOf(message.host).map((d) => `*://${d}/*`);
  // This has to come first: Chrome only asks right after a click.
  const allowed = chrome.permissions.request({ origins });
  try {
    await capture(message, allowed);
    const said = message.mode === "once" ? `Signed in to ${message.host} once` : `Saved the login of ${message.host}`;
    await show("✓", "#7cc596", said);
    return { ok: true, said };
  } catch (e) {
    await show("!", "#f2857b", e.message);
    throw e;
  } finally {
    await chrome.permissions.remove({ origins });
  }
}

/** Puts the result on the toolbar too, for when the popup is closed. Opening the popup takes it off again. */
async function show(text, color, title) {
  await chrome.action.setBadgeBackgroundColor({ color });
  await chrome.action.setBadgeText({ text });
  await chrome.action.setTitle({ title });
}

chrome.runtime.onMessage.addListener((message, _sender, answer) => {
  const work = message.type === "status" ? ask({ type: "status" }) : signIn(message);
  work.then(answer, (e) => answer({ ok: false, error: e.message }));
  return true;
});
