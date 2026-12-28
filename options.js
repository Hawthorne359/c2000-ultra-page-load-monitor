function fill(settings) {
  document.getElementById("routerBaseUrl").value = settings.routerBaseUrl || "";
  document.getElementById("candidateBases").value = Array.isArray(settings.candidateBases)
    ? settings.candidateBases.join("\n")
    : (settings.candidateBases || "");
  document.getElementById("uploadToken").value = settings.uploadToken || "";
  document.getElementById("autoUpload").checked = !!settings.autoUpload;
  document.getElementById("slowRatio").value = settings.slowRatio;
  document.getElementById("slowMarginMs").value = settings.slowMarginMs;
  document.getElementById("sensRelFrac").value = settings.sensRelFrac;
  document.getElementById("sensAbsMs").value = settings.sensAbsMs;
  document.getElementById("hardSlowMs").value = settings.hardSlowMs;
  document.getElementById("useHardSlow").checked = !!settings.useHardSlow;
}
function readSettingsFromForm() {
  return {
    routerBaseUrl: document.getElementById("routerBaseUrl").value.trim(),
    candidateBases: document.getElementById("candidateBases").value,
    uploadToken: document.getElementById("uploadToken").value.trim(),
    autoUpload: document.getElementById("autoUpload").checked,
    slowRatio: Number(document.getElementById("slowRatio").value),
    slowMarginMs: Number(document.getElementById("slowMarginMs").value),
    sensRelFrac: Number(document.getElementById("sensRelFrac").value),
    sensAbsMs: Number(document.getElementById("sensAbsMs").value),
    hardSlowMs: Number(document.getElementById("hardSlowMs").value),
    useHardSlow: document.getElementById("useHardSlow").checked
  };
}
chrome.runtime.sendMessage({ type: "getStatus" }, (data) => {
  if (data?.settings) fill(data.settings);
  if (data?.routerState) {
    const rs = data.routerState;
    document.getElementById("status").textContent =
      "路由器状态：" + (rs.online ? "在线" : "不在线/未连通") +
      (rs.base ? (" · " + rs.base) : "") +
      (rs.lastError ? (" · " + rs.lastError) : "");
  }
});
document.getElementById("save").onclick = () => {
  chrome.runtime.sendMessage({ type: "saveSettings", settings: readSettingsFromForm() }, (res) => {
    document.getElementById("status").textContent = res?.ok ? "已保存" : "保存失败";
    if (res?.settings) fill(res.settings);
  });
};
document.getElementById("clear").onclick = () => {
  chrome.runtime.sendMessage({ type: "clearRecords" }, (res) => {
    document.getElementById("status").textContent = res?.ok ? "已清空本地记录" : "清空失败";
  });
};
document.getElementById("ping").onclick = () => {
  document.getElementById("status").textContent = "探测中…";
  chrome.runtime.sendMessage({ type: "pingRouter" }, (res) => {
    if (!res) {
      document.getElementById("status").textContent = "探测失败";
      return;
    }
    document.getElementById("status").textContent = res.online
      ? ("在线 · " + (res.base || res.postUrl || ""))
      : ("不在线 · " + (res.reason || "unreachable") + (res.tried ? ("\n试过：" + res.tried.join(", ")) : ""));
  });
};
document.getElementById("flush").onclick = () => {
  document.getElementById("status").textContent = "补传中…";
  chrome.runtime.sendMessage({ type: "flushNow" }, (res) => {
    document.getElementById("status").textContent = JSON.stringify(res || { ok: false }, null, 2);
  });
};
