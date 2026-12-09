// The extension's settings: the workbench's port, and what the last delivery
// said. The key is fetched from the workbench by the background, not typed.
const portBox = document.getElementById("port");
const last = document.getElementById("last");

function showLast(entry) {
  if (!entry) return;
  const time = new Date(entry.at).toLocaleTimeString("zh-CN", { hour12: false });
  last.textContent = `${time}　${entry.ok ? "" : "没送成："}${entry.message}`;
}

chrome.storage.local.get(["port", "last"]).then(({ port, last: entry }) => {
  if (port) portBox.value = String(port);
  showLast(entry);
});

document.getElementById("save").addEventListener("click", async () => {
  const port = Number(portBox.value.trim());
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    last.textContent = "端口不对。常驻的工作台是 4174。";
    return;
  }
  // A new port may be a different workbench: its key is fetched again.
  await chrome.storage.local.set({ port });
  await chrome.storage.local.remove("key");
  last.textContent = "存好了。刷新淘股吧\"我的关注\"页或雪球作者的主页就会送。";
});

chrome.storage.onChanged.addListener((changes) => {
  if (changes.last) showLast(changes.last.newValue);
});
