// Shows the site in front and two buttons. `background.js` does the work, since Chrome can close this at any time.

const [site, picker, task, once, save, said] = ["site", "for", "task", "once", "save", "said"].map((id) => document.getElementById(id));

function say(text, kind = "") {
  said.className = kind;
  said.textContent = text;
}

/** Runs one of the two buttons for the site that's shown. */
async function start(mode, tab, host) {
  once.disabled = save.disabled = true;
  say("Working…");
  const answer = await chrome.runtime.sendMessage({ type: "sign-in", mode, tabId: tab.id, host, taskId: mode === "once" ? task.value : "" });
  // It's on screen here, so the toolbar needn't show it as well.
  await takeResult();
  say(answer.ok ? answer.said : answer.error, answer.ok ? "good" : "bad");
  once.disabled = !task.value;
  save.disabled = false;
}

/** Takes the last result off the toolbar and gives its text, or "". */
async function takeResult() {
  const [badge, text] = await Promise.all([chrome.action.getBadgeText({}), chrome.action.getTitle({})]);
  await Promise.all([chrome.action.setBadgeText({ text: "" }), chrome.action.setTitle({ title: "" })]);
  return badge ? { text, kind: badge === "!" ? "bad" : "good" } : { text: "", kind: "" };
}

async function open() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const url = new URL(tab?.url || "about:blank");
  const host = url.hostname;
  site.textContent = host || "No site";
  const last = await takeResult();
  if (url.protocol !== "https:") {
    say("Open a site with https to sign in to it");
    return;
  }

  say(last.text, last.kind);
  const answer = await chrome.runtime.sendMessage({ type: "status" });
  if (!answer.ok) {
    say(answer.error, "bad");
    return;
  }
  task.replaceChildren(...answer.tasks.map((t) => new Option(t.label, t.id)));
  picker.hidden = answer.tasks.length === 0;
  once.disabled = answer.tasks.length === 0;
  save.disabled = false;
  if (answer.tasks.length === 0 && !last.text) say("Start a task in the One App to sign it in once");
  once.addEventListener("click", () => start("once", tab, host));
  save.addEventListener("click", () => start("save", tab, host));
}

open();
