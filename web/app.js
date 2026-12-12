const $ = (id) => document.getElementById(id);

function storageGet(storage, key) {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function storageSet(storage, key, value) {
  try {
    storage.setItem(key, value);
  } catch {
    /* private mode or blocked storage: carry on without it */
  }
}

function storageRemove(storage, key) {
  try {
    storage.removeItem(key);
  } catch {
    /* ignore */
  }
}

const state = {
  info: null,
  role: "guest", // "admin" (the PC), "device" (a paired phone) or "guest"
  adminToken: storageGet(sessionStorage, "rift_admin_token"),
  deviceToken: storageGet(localStorage, "rift_device_token"),
  device: null,
  devices: [], // admin: every paired device
  peers: [], // phone: the other paired devices
  pending: [],
  files: [],
  chosenFiles: [],
  chunkSize: 4 * 1024 * 1024,
  busy: false,
  toastTimer: null,
  signature: "",
  qrTimer: null,
};

const PAGE_TITLES = {
  home: "Overview",
  send: "Send files",
  receive: "Inbox",
  devices: "Devices",
  history: "Transfer history",
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isLoopback() {
  return ["localhost", "127.0.0.1", "::1"].includes(location.hostname);
}

function isAdmin() {
  return Boolean(state.adminToken) && state.role === "admin";
}

/* ---------- small UI helpers ---------- */

function setNotice(message, isError = false) {
  const notice = $("notice");
  if (!notice) return;

  notice.textContent = message;
  notice.classList.toggle("error", isError);
  notice.classList.toggle("hidden", !message);
}

function showToast(message, isError = false) {
  let toast = $("rift-toast");

  if (!toast) {
    toast = document.createElement("div");
    toast.id = "rift-toast";
    toast.className = "toast";
    toast.setAttribute("role", "status");
    document.body.appendChild(toast);
  }

  toast.textContent = message;
  toast.classList.toggle("error", isError);
  toast.classList.add("show");

  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => toast.classList.remove("show"), 3500);
}

function showError(error) {
  if (error && error.revoked) return; // already explained on screen
  console.error(error);
  showToast(error.message || "Something went wrong.", true);
}

function makeButton(label, className, handler) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className || "button secondary";
  button.textContent = label;
  button.addEventListener("click", handler);
  return button;
}

function makeEmpty(message) {
  const empty = document.createElement("div");
  empty.className = "empty-state";
  empty.textContent = message;
  return empty;
}

function humanSize(bytes) {
  if (!Number.isFinite(Number(bytes)) || Number(bytes) <= 0) return "0 B";

  const units = ["B", "KB", "MB", "GB", "TB"];
  const index = Math.min(
    Math.floor(Math.log(Number(bytes)) / Math.log(1024)),
    units.length - 1,
  );

  return `${(Number(bytes) / 1024 ** index).toFixed(index ? 2 : 0)} ${units[index]}`;
}

function fileSymbol(filename = "") {
  const ext = filename.split(".").pop().toLowerCase();

  if (["png", "jpg", "jpeg", "gif", "webp", "heic", "svg"].includes(ext))
    return "▧";
  if (["mp4", "mov", "mkv", "avi", "webm", "m4v"].includes(ext)) return "▷";
  if (["doc", "docx", "txt", "rtf", "pdf"].includes(ext)) return "▤";
  if (["zip", "rar", "7z", "gz"].includes(ext)) return "▱";

  return "▤";
}

function formatDate(value) {
  if (!value) return "Date unavailable";

  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

/* ---------- requests ---------- */

function authHeaders(extra = {}) {
  const headers = { ...extra };

  if (state.adminToken) {
    headers["X-Rift-Admin"] = state.adminToken;
  } else if (state.deviceToken) {
    headers["X-Rift-Device-Token"] = state.deviceToken;
  }

  return headers;
}

function readableError(text, status) {
  try {
    const data = JSON.parse(text);
    if (typeof data.detail === "string") return data.detail;
    if (Array.isArray(data.detail)) return "The request was not valid.";
  } catch {
    /* not JSON */
  }
  return text || `Request failed (${status})`;
}

async function request(url, options = {}) {
  const headers = authHeaders(options.headers || {});

  if (
    options.body &&
    typeof options.body === "string" &&
    !headers["Content-Type"]
  ) {
    headers["Content-Type"] = "application/json";
  }

  const response = await fetch(url, {
    ...options,
    headers,
  });

  if (!response.ok) {
    const error = new Error(
      readableError(await response.text(), response.status),
    );
    error.status = response.status;

    // The PC removed or replaced this phone's pairing: say so, once, clearly.
    if (response.status === 401 && state.role === "device") {
      handleRevoked();
      error.revoked = true;
    }

    throw error;
  }

  if (response.status === 204) return null;

  const type = response.headers.get("content-type") || "";
  return type.includes("application/json") ? response.json() : response;
}

// Weak Wi-Fi and hotspots drop requests. Retry network failures and server
// hiccups, but give up straight away on real answers like "not allowed".
async function withRetry(task, tries = 6) {
  let delay = 800;

  for (let attempt = 1; ; attempt++) {
    try {
      return await task();
    } catch (error) {
      const status = error.status;
      const permanent =
        status && status >= 400 && status < 500 && ![408, 429].includes(status);

      if (permanent || attempt >= tries) throw error;

      const note = $("send-status");
      if (note) note.textContent = "Connection hiccup, retrying…";

      await sleep(delay);
      delay = Math.min(delay * 2, 8000);
    }
  }
}

/* ---------- navigation ---------- */

function showPage(name) {
  let page = PAGE_TITLES[name] ? name : "home";
  if (page === "devices" && !isAdmin()) page = "home";

  document.querySelectorAll(".page").forEach((element) => {
    element.classList.toggle("active-page", element.id === `page-${page}`);
    element.classList.toggle("active", element.id === `page-${page}`);
  });

  document.querySelectorAll("[data-page]").forEach((element) => {
    element.classList.toggle("active", element.dataset.page === page);
  });

  if ($("page-title")) $("page-title").textContent = PAGE_TITLES[page];

  if (state.role !== "guest") {
    if (page === "devices") refreshDevices().catch(showError);
    else refreshAll(true).catch(showError);
  }

  window.scrollTo({ top: 0, behavior: "smooth" });
}

document.querySelectorAll("[data-page]").forEach((element) => {
  element.addEventListener("click", (event) => {
    event.preventDefault();
    showPage(element.dataset.page);
  });
});

function setConnection(label, network) {
  if ($("connection-label")) $("connection-label").textContent = label;
  if ($("network-label")) $("network-label").textContent = network;
}

function applyRole() {
  const role = state.role;

  document.querySelectorAll(".admin-only").forEach((element) => {
    element.classList.toggle("hidden", role !== "admin");
  });

  document.querySelectorAll(".device-only").forEach((element) => {
    // The install tip has its own rules; everything else follows the role.
    if (element.id === "install-tip") return;
    element.classList.toggle("hidden", role !== "device");
  });

  document.querySelectorAll(".guest-only").forEach((element) => {
    element.classList.toggle("hidden", role !== "guest");
  });

  updateInstallTip();
}

/* ---------- pairing ---------- */

async function bootstrapAdmin() {
  if (!isLoopback()) return false;

  try {
    const data = await request("/api/admin/bootstrap", {
      method: "GET",
      headers: {},
    });

    const secret =
      data.admin_token || data.admin_secret || data.secret || data.token;

    if (!secret) return false;

    state.adminToken = secret;
    storageSet(sessionStorage, "rift_admin_token", secret);
    return true;
  } catch (error) {
    console.warn("Admin bootstrap unavailable:", error.message);
    return false;
  }
}

function suggestedDeviceName() {
  const agent = navigator.userAgent;
  if (/iPhone/i.test(agent)) return "My iPhone";
  if (/iPad/i.test(agent)) return "My iPad";
  if (/Android/i.test(agent)) return "My Android phone";
  return "My device";
}

async function beginPairing(code) {
  setNotice("Requesting approval from the RiftTransfer PC…");

  const deviceName =
    (prompt("Give this device a name:", suggestedDeviceName()) || "")
      .trim()
      .slice(0, 80) || suggestedDeviceName();

  try {
    const result = await request("/api/pair/request", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        code,
        device_name: deviceName,
      }),
    });

    const requestId = result.request_id;
    const pairSecret = result.pair_secret;

    if (!requestId || !pairSecret) {
      throw new Error("The server returned an incomplete pairing response.");
    }

    history.replaceState({}, "", location.pathname);

    setNotice("Pairing request sent. Approve this device on the PC.");

    const give_up_at = Date.now() + 12 * 60 * 1000;

    while (Date.now() < give_up_at) {
      await sleep(1800);

      const status = await request(
        `/api/pair/status/${encodeURIComponent(requestId)}`,
        {
          method: "GET",
          headers: { "X-Rift-Pair-Secret": pairSecret },
        },
      );

      const value = String(status.status || "pending").toLowerCase();

      if (["approved", "paired", "complete", "completed"].includes(value)) {
        const deviceToken =
          status.device_token || status.token || status.issued_token;

        if (!deviceToken) {
          throw new Error(
            "The PC approved this device, but the server did not return its device token. Pair again.",
          );
        }

        state.deviceToken = deviceToken;
        storageSet(localStorage, "rift_device_token", deviceToken);

        if (status.device_id != null) {
          storageSet(localStorage, "rift_device_id", String(status.device_id));
        }

        setNotice("Device approved. Connecting…");
        location.reload();
        return;
      }

      if (["rejected", "denied"].includes(value)) {
        setNotice("The pairing request was rejected on the PC.", true);
        return;
      }

      if (["expired", "cancelled", "canceled"].includes(value)) {
        setNotice(
          "This pairing request expired. Scan a newly generated QR code.",
          true,
        );
        return;
      }
    }

    setNotice("Pairing timed out. Scan a fresh QR code and try again.", true);
  } catch (error) {
    setNotice(`Pairing failed: ${error.message}`, true);
    showToast(error.message, true);
  }
}

$("manual-pair-btn")?.addEventListener("click", () => {
  const raw = ($("manual-code")?.value || "").trim();

  // Accept either the bare code or a whole pasted pairing link.
  const code = raw.includes("pair=")
    ? new URLSearchParams(raw.split("?")[1] || "").get("pair") || ""
    : raw;

  if (!code) {
    showToast("Type the pairing code shown on the PC.", true);
    return;
  }

  beginPairing(code);
});

async function generatePairingQR(quiet = false) {
  if (!isAdmin()) return;

  try {
    const data = await request("/api/admin/pairing", { method: "GET" });

    const image = $("pair-qr");
    const placeholder = $("qr-placeholder");
    const qrData = data.qr_data || data.qr || data.qr_code;
    const code = data.code || data.pairing_code;

    if (image && qrData) {
      image.src = qrData;
      image.classList.remove("hidden");
    }

    if (placeholder) placeholder.classList.toggle("hidden", Boolean(qrData));

    if ($("pair-code-label")) {
      $("pair-code-label").textContent = code
        ? `Pairing code: ${code}`
        : "QR code generated";
    }

    if ($("pair-expiry")) {
      $("pair-expiry").textContent = data.expires_at
        ? `Expires ${formatDate(data.expires_at)} · renews automatically`
        : "This code expires after a short time.";
    }

    // Keep a fresh code on screen without anyone pressing a button.
    clearTimeout(state.qrTimer);
    state.qrTimer = setTimeout(() => generatePairingQR(true), 9 * 60 * 1000);

    if (!quiet) showToast("A new pairing QR code is ready.");
  } catch (error) {
    if (!quiet) showError(error);
  }
}

$("generate-qr")?.addEventListener("click", () => generatePairingQR(false));

/* ---------- identity ---------- */

async function loadIdentity() {
  if (state.adminToken) {
    try {
      const data = await request("/api/admin/devices");
      state.devices = Array.isArray(data) ? data : data.devices || [];
      return "admin";
    } catch {
      state.adminToken = null;
      storageRemove(sessionStorage, "rift_admin_token");
    }
  }

  if (state.deviceToken) {
    try {
      const me = await request("/api/devices/me");
      state.device = me.device || me;
      return "device";
    } catch (error) {
      // Only forget the pairing when the PC says it is no longer valid.
      // A network error must not log the phone out.
      if (error.status === 401) {
        state.deviceToken = null;
        storageRemove(localStorage, "rift_device_token");
        storageRemove(localStorage, "rift_device_id");
      } else {
        throw error;
      }
    }
  }

  return "guest";
}

function handleRevoked() {
  if (state.role !== "device") return;

  state.role = "guest";
  state.deviceToken = null;
  state.device = null;
  state.peers = [];
  state.files = [];
  state.chosenFiles = [];
  storageRemove(localStorage, "rift_device_token");
  storageRemove(localStorage, "rift_device_id");

  applyRole();
  renderEverything();
  setConnection("Not paired", state.info ? `${state.info.ip}:${state.info.port}` : "");
  setNotice(
    "The PC removed or replaced this device. Pair again to keep using it: scan the QR code, or type the pairing code below.",
    true,
  );
  showPage("home");
}

/* ---------- data refresh ---------- */

function listSignature() {
  return JSON.stringify([
    state.files.map((f) => [f.id, f.target_device_id, f.target_name]),
    state.devices.map((d) => [d.id, d.name, d.can_upload, d.can_download, [...(d.links || [])].sort()]),
    state.peers.map((p) => p.id),
    state.pending.map((p) => p.id),
    state.device && [
      state.device.id,
      state.device.can_upload,
      state.device.can_download,
    ],
  ]);
}

async function refreshAll(force = false) {
  if (state.role === "guest") return;

  if (isAdmin()) {
    const [devicesResult, pendingResult, filesResult] = await Promise.all([
      request("/api/admin/devices"),
      request("/api/admin/pair-requests"),
      request("/api/files"),
    ]);

    state.devices = devicesResult.devices || [];
    state.pending = pendingResult.requests || [];
    state.files = filesResult.files || [];
  } else {
    const [meResult, peersResult, filesResult] = await Promise.all([
      request("/api/devices/me"),
      request("/api/devices/peers"),
      request("/api/files"),
    ]);

    state.device = meResult.device || meResult;
    state.peers = peersResult.peers || [];
    state.files = filesResult.files || [];
  }

  // Only redraw when something really changed, so open dropdowns
  // are not snatched away while you are choosing from them.
  const signature = listSignature();
  if (!force && signature === state.signature) return;
  state.signature = signature;

  renderEverything();
}

function renderEverything() {
  updateStats();
  updatePendingBadge();
  renderPendingPreview();
  renderRecentFiles();
  renderFileLists();
  renderSendTargets();
  renderSelectedFiles();

  if (isAdmin()) {
    renderDevices();
    renderPendingRequests();
  } else {
    configureDeviceNotice();
  }
}

async function refreshDevices() {
  await refreshAll(true);
}

function updateStats() {
  if ($("stat-ip")) {
    $("stat-ip").textContent = state.info
      ? `${state.info.ip || "Local network"}:${state.info.port || 8765}`
      : "—";
  }

  if ($("stat-devices")) {
    $("stat-devices").textContent = isAdmin()
      ? String(state.devices.length)
      : String(state.peers.length + (state.device ? 1 : 0));
  }

  if ($("stat-files")) $("stat-files").textContent = String(state.files.length);
}

function updatePendingBadge() {
  const count = state.pending.length;

  if ($("pending-count")) $("pending-count").textContent = String(count);

  if ($("pending-badge")) {
    $("pending-badge").textContent = String(count);
    $("pending-badge").classList.toggle("hidden", count === 0);
  }
}

function configureDeviceNotice() {
  if (!state.device) return;

  if (!state.device.can_upload && !state.device.can_download) {
    setNotice("The PC has switched off sending and receiving for this device.");
  } else if (!state.device.can_upload) {
    setNotice("This device is not allowed to send files. Ask the PC owner.");
  } else if (!state.device.can_download) {
    setNotice("This device can send files but not receive them.");
  } else {
    setNotice("");
  }
}

/* ---------- file lists ---------- */

function fileRoute(file) {
  const from = file.owner_name || (file.owner_device_id ? "A removed device" : "PC");

  let to;
  if (file.target_name) to = file.target_name;
  else if (file.target_device_id) to = "A removed device";
  else if (file.owner_device_id) to = "PC";
  else to = "Nobody yet";

  return `${from} → ${to}`;
}

function inboxFiles() {
  if (isAdmin()) return state.files.filter((f) => f.owner_device_id);
  const me = state.device?.id;
  return state.files.filter((f) => f.target_device_id === me);
}

function sentFiles() {
  if (isAdmin()) return state.files.filter((f) => !f.owner_device_id);
  const me = state.device?.id;
  return state.files.filter((f) => f.owner_device_id === me);
}

function fillList(id, files, emptyMessage) {
  const container = $(id);
  if (!container) return;

  container.replaceChildren();

  if (!files.length) {
    container.appendChild(makeEmpty(emptyMessage));
    return;
  }

  files.forEach((file) => {
    container.appendChild(createFileRow(file, isAdmin()));
  });
}

function renderFileLists() {
  fillList(
    "receive-files",
    inboxFiles(),
    isAdmin()
      ? "Nothing received from your devices yet."
      : "Nothing has been sent to this device yet.",
  );
  fillList("sent-files", sentFiles(), "Nothing sent from here yet.");
  fillList("history-files", state.files, "No file records available yet.");

  if ($("receive-intro")) {
    $("receive-intro").textContent = isAdmin()
      ? "Files your phones sent. They are also saved in the Received folder next to RiftTransfer."
      : "Files other devices sent to this one appear here.";
  }
}

function renderRecentFiles() {
  const container = $("recent-files");
  if (!container) return;

  container.replaceChildren();

  if (!state.files.length) {
    container.appendChild(
      makeEmpty("No files yet. Files you send or receive will appear here."),
    );
    return;
  }

  state.files.slice(0, 5).forEach((file) => {
    const item = document.createElement("div");
    item.className = "recent-file";

    const name = document.createElement("p");
    name.className = "recent-file-name";
    name.textContent = file.filename || "Unnamed file";

    const meta = document.createElement("p");
    meta.className = "recent-file-size";
    meta.textContent = `${humanSize(file.size)} · ${fileRoute(file)}`;

    item.append(name, meta);
    container.appendChild(item);
  });
}

function createFileRow(file, adminMode = false) {
  const row = document.createElement("div");
  row.className = "file-row";

  const icon = document.createElement("span");
  icon.className = "file-type-icon";
  icon.textContent = fileSymbol(file.filename);

  const details = document.createElement("span");
  details.className = "file-details";

  const name = document.createElement("strong");
  name.textContent = file.filename || "Unnamed file";

  const meta = document.createElement("small");
  meta.textContent = `${humanSize(file.size)} · ${fileRoute(file)} · ${formatDate(file.created_at)}`;

  details.append(name, meta);

  const actions = document.createElement("div");
  actions.className = "file-actions";

  actions.appendChild(
    makeButton("Download", "button secondary", () => downloadFile(file)),
  );

  if (adminMode) {
    const shareSelect = document.createElement("select");
    shareSelect.className = "share-select";

    const first = document.createElement("option");
    first.value = "";
    first.textContent = file.target_device_id ? "Share with another…" : "Share with…";
    shareSelect.appendChild(first);

    state.devices.forEach((device) => {
      if (device.id === file.target_device_id) return;
      const option = document.createElement("option");
      option.value = device.id;
      option.textContent = device.name || `Device ${device.id}`;
      shareSelect.appendChild(option);
    });

    shareSelect.addEventListener("change", async () => {
      if (!shareSelect.value) return;

      try {
        await request(`/api/admin/files/${encodeURIComponent(file.id)}/share`, {
          method: "POST",
          body: JSON.stringify({ device_id: shareSelect.value }),
        });
        showToast("File shared with the selected device.");
        await refreshAll(true);
      } catch (error) {
        showError(error);
      }
    });

    actions.appendChild(shareSelect);

    if (file.target_device_id) {
      actions.appendChild(
        makeButton("Unshare", "button secondary", async () => {
          try {
            await request(
              `/api/admin/files/${encodeURIComponent(file.id)}/share`,
              { method: "DELETE" },
            );
            showToast("File sharing removed.");
            await refreshAll(true);
          } catch (error) {
            showError(error);
          }
        }),
      );
    }

    actions.appendChild(
      makeButton("Delete", "button danger", async () => {
        if (!confirm(`Delete ${file.filename || "this file"}?`)) return;

        try {
          await request(`/api/admin/files/${encodeURIComponent(file.id)}`, {
            method: "DELETE",
          });
          showToast("File deleted.");
          await refreshAll(true);
        } catch (error) {
          showError(error);
        }
      }),
    );
  }

  row.append(icon, details, actions);
  return row;
}

// The browser streams the file straight to disk from a short-lived link.
// (The old way loaded the whole video into memory first, which crashes
// phones on big files.)
async function downloadFile(file) {
  try {
    const ticket = await request(
      `/api/download-ticket/${encodeURIComponent(file.id)}`,
      { method: "POST" },
    );

    const link = document.createElement("a");
    link.href = ticket.url;
    link.download = file.filename || "download";
    document.body.appendChild(link);
    link.click();
    link.remove();

    showToast("Download started.");
  } catch (error) {
    showError(error);
  }
}

$("refresh-files")?.addEventListener("click", () => {
  refreshAll(true)
    .then(() => showToast("Refreshed."))
    .catch(showError);
});

$("refresh-history")?.addEventListener("click", () => {
  refreshAll(true)
    .then(() => showToast("History refreshed."))
    .catch(showError);
});

$("refresh-pending")?.addEventListener("click", () => {
  refreshAll(true)
    .then(() => showToast("Device list refreshed."))
    .catch(showError);
});

document.querySelectorAll(".js-open-folder").forEach((button) => {
  button.addEventListener("click", async () => {
    try {
      await request("/api/admin/open-folder", { method: "POST" });
    } catch (error) {
      showError(error);
    }
  });
});

/* ---------- admin: pending requests and devices ---------- */

function renderPendingPreview() {
  const container = $("pending-preview");
  if (!container) return;

  container.replaceChildren();

  if (!state.pending.length) {
    container.appendChild(makeEmpty("No devices waiting for approval."));
    return;
  }

  const requestItem = state.pending[0];
  const copy = document.createElement("p");
  copy.textContent = `${requestItem.name || "A device"} is waiting for approval.`;
  container.appendChild(copy);

  container.appendChild(
    makeButton("Review request", "button secondary", () => showPage("devices")),
  );
}

async function approveRequest(id, replaceDeviceId) {
  try {
    await request(`/api/admin/pair-requests/${encodeURIComponent(id)}/approve`, {
      method: "POST",
      body: JSON.stringify({ replace_device_id: replaceDeviceId || null }),
    });
    showToast(replaceDeviceId ? "Device approved, old entry replaced." : "Device approved.");
    await refreshAll(true);
  } catch (error) {
    showError(error);
  }
}

function renderPendingRequests() {
  const container = $("pending-requests");
  if (!container) return;

  container.replaceChildren();

  if (!state.pending.length) {
    container.appendChild(makeEmpty("No pending requests."));
    return;
  }

  state.pending.forEach((item) => {
    const row = document.createElement("div");
    row.className = "device-card";

    const details = document.createElement("div");
    details.className = "file-details";

    const name = document.createElement("strong");
    name.textContent = item.name || "Unnamed device";

    const meta = document.createElement("small");
    meta.textContent = `Requested ${formatDate(item.created_at)}`;

    details.append(name, meta);

    const actions = document.createElement("div");
    actions.className = "device-actions";

    // Is this the same phone pairing again? Offer to replace the old entry.
    const sameName = state.devices.filter(
      (d) => (d.name || "").toLowerCase() === (item.name || "").toLowerCase(),
    );

    if (sameName.length) {
      const old = sameName[0];
      actions.append(
        makeButton("Approve & replace old", "button primary", () =>
          approveRequest(item.id, old.id),
        ),
        makeButton("Approve as new", "button secondary", () =>
          approveRequest(item.id, null),
        ),
      );
      const hint = document.createElement("small");
      hint.className = "replace-hint";
      hint.textContent = `A device called "${old.name}" already exists. Replace it if this is the same phone.`;
      details.appendChild(hint);
    } else {
      actions.append(
        makeButton("Approve", "button primary", () => approveRequest(item.id, null)),
      );
    }

    actions.append(
      makeButton("Reject", "button secondary", async () => {
        try {
          await request(
            `/api/admin/pair-requests/${encodeURIComponent(item.id)}/reject`,
            { method: "POST" },
          );
          showToast("Pairing request rejected.");
          await refreshAll(true);
        } catch (error) {
          showError(error);
        }
      }),
    );

    row.append(details, actions);
    container.appendChild(row);
  });
}

function renderDevices() {
  const container = $("paired-devices");
  if (!container) return;

  container.replaceChildren();

  if (!state.devices.length) {
    container.appendChild(makeEmpty("No paired devices yet."));
    return;
  }

  state.devices.forEach((device) => {
    const card = document.createElement("div");
    card.className = "device-card";

    const title = document.createElement("strong");
    title.textContent = device.name || `Device ${device.id}`;

    const meta = document.createElement("small");
    meta.textContent = `Last seen: ${formatDate(device.last_seen)}`;

    const details = document.createElement("div");
    details.className = "file-details";
    details.append(title, meta);

    const permissions = document.createElement("div");
    permissions.className = "permission-controls";

    const uploadLabel = document.createElement("label");
    const uploadCheck = document.createElement("input");
    uploadCheck.type = "checkbox";
    uploadCheck.checked = Boolean(device.can_upload);
    uploadLabel.append(uploadCheck, document.createTextNode(" Can send"));

    const downloadLabel = document.createElement("label");
    const downloadCheck = document.createElement("input");
    downloadCheck.type = "checkbox";
    downloadCheck.checked = Boolean(device.can_download);
    downloadLabel.append(downloadCheck, document.createTextNode(" Can receive"));

    const savePermissions = async () => {
      try {
        await request(
          `/api/admin/devices/${encodeURIComponent(device.id)}/permissions`,
          {
            method: "PATCH",
            body: JSON.stringify({
              can_upload: uploadCheck.checked,
              can_download: downloadCheck.checked,
            }),
          },
        );

        showToast(`Permissions updated for ${device.name || "device"}.`);
        await refreshAll(true);
      } catch (error) {
        uploadCheck.checked = Boolean(device.can_upload);
        downloadCheck.checked = Boolean(device.can_download);
        showError(error);
      }
    };

    uploadCheck.addEventListener("change", savePermissions);
    downloadCheck.addEventListener("change", savePermissions);

    permissions.append(uploadLabel, downloadLabel);

    const revoke = makeButton("Revoke access", "button danger", async () => {
      if (!confirm(`Revoke access for ${device.name || "this device"}?`)) return;

      try {
        await request(`/api/admin/devices/${encodeURIComponent(device.id)}`, {
          method: "DELETE",
        });

        showToast("Device access revoked.");
        await refreshAll(true);
      } catch (error) {
        showError(error);
      }
    });

    // Who this device may exchange files with. Private unless you tick a box.
    const connections = document.createElement("div");
    connections.className = "link-controls";

    const connectionsTitle = document.createElement("small");
    connectionsTitle.className = "link-title";
    connections.appendChild(connectionsTitle);

    const others = state.devices.filter((other) => other.id !== device.id);
    const linked = new Set(device.links || []);

    if (!others.length) {
      connectionsTitle.textContent =
        "Pair another device if you want them to exchange files.";
    } else {
      connectionsTitle.textContent = linked.size
        ? "Can exchange files with:"
        : "Private: can only send to this PC. Tick a device to let them exchange files:";

      others.forEach((other) => {
        const label = document.createElement("label");
        label.className = "link-option";

        const box = document.createElement("input");
        box.type = "checkbox";
        box.checked = linked.has(other.id);

        box.addEventListener("change", async () => {
          const wanted = box.checked;
          try {
            await request("/api/admin/links", {
              method: "PUT",
              body: JSON.stringify({
                device_a: device.id,
                device_b: other.id,
                linked: wanted,
              }),
            });

            showToast(
              wanted
                ? `${device.name} and ${other.name} can now exchange files.`
                : `${device.name} and ${other.name} are no longer connected.`,
            );
            await refreshAll(true);
          } catch (error) {
            box.checked = !wanted;
            showError(error);
          }
        });

        label.append(box, document.createTextNode(` ${other.name || "Device"}`));
        connections.appendChild(label);
      });
    }

    card.append(details, permissions, revoke, connections);
    container.appendChild(card);
  });
}

/* ---------- sending ---------- */

function canSend() {
  if (isAdmin()) return true;
  return Boolean(state.device?.can_upload);
}

function renderSendTargets() {
  const select = $("send-target");
  if (!select) return;

  const previous =
    select.value || storageGet(localStorage, "rift_last_target") || "";
  select.replaceChildren();

  if (isAdmin()) {
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = "Choose a device";
    select.appendChild(placeholder);

    state.devices.forEach((device) => {
      const option = document.createElement("option");
      option.value = device.id;
      option.textContent = device.name || `Device ${device.id}`;
      select.appendChild(option);
    });

    if (state.devices.some((d) => d.id === previous)) select.value = previous;
    else if (state.devices.length === 1) select.value = state.devices[0].id;
  } else {
    const pc = document.createElement("option");
    pc.value = "";
    pc.textContent = "The PC (saved in its Received folder)";
    select.appendChild(pc);

    state.peers.forEach((peer) => {
      const option = document.createElement("option");
      option.value = peer.id;
      option.textContent = `${peer.name} (through the PC)`;
      select.appendChild(option);
    });

    if (state.peers.some((p) => p.id === previous)) select.value = previous;
  }

  if ($("send-intro")) {
    $("send-intro").textContent = isAdmin()
      ? "Send files from this PC to a paired device."
      : "Send files to the PC, or to another paired device. Other devices get them through the PC, so keep the PC app running.";
  }

  if ($("send-hint")) {
    const base =
      "Big video? Keep this screen on until it finishes. If the connection drops, pick the same file again and it carries on where it stopped.";

    $("send-hint").textContent = isAdmin()
      ? ""
      : state.peers.length
        ? base
        : `${base} Other devices show up here once the PC owner connects them to this one.`;
  }
}

$("send-target")?.addEventListener("change", (event) => {
  storageSet(localStorage, "rift_last_target", event.target.value || "");
});

const RESUME_KEY = "rift_resume";

function loadResumeMap() {
  try {
    return JSON.parse(storageGet(localStorage, RESUME_KEY) || "{}") || {};
  } catch {
    return {};
  }
}

function saveResumeMap(map) {
  const entries = Object.entries(map).slice(-30); // never grow forever
  storageSet(localStorage, RESUME_KEY, JSON.stringify(Object.fromEntries(entries)));
}

function resumeKeyFor(file, targetId) {
  return [file.name, file.size, file.lastModified, targetId || ""].join("|");
}

function setProgress(percent, text) {
  const bar = $("send-progress-bar");
  if (bar) bar.style.width = `${Math.min(100, percent)}%`;

  const track = $("send-progress-track");
  if (track) track.classList.remove("hidden");

  if ($("send-status") && text) $("send-status").textContent = text;
}

async function uploadOneFile(file, targetDeviceId, position, total) {
  const prefix = total > 1 ? `File ${position} of ${total} · ` : "";
  const key = resumeKeyFor(file, targetDeviceId);

  let uploadId = null;
  let chunkSize = state.chunkSize;
  let chunkCount = 0;
  const have = new Set();

  // Did an earlier attempt of this exact file stop halfway? Pick it up again.
  const resumeMap = loadResumeMap();
  if (resumeMap[key]) {
    try {
      const status = await request(
        `/api/upload/status/${encodeURIComponent(resumeMap[key])}`,
      );
      uploadId = resumeMap[key];
      chunkSize = Number(status.chunk_size) || chunkSize;
      chunkCount = Number(status.chunks_expected);
      status.received.forEach((index) => have.add(index));
    } catch (error) {
      if (error.status && error.status < 500) {
        delete resumeMap[key];
        saveResumeMap(resumeMap);
      } else {
        throw error;
      }
    }
  }

  if (!uploadId) {
    const start = await withRetry(() =>
      request("/api/upload/start", {
        method: "POST",
        body: JSON.stringify({
          filename: file.name,
          size: file.size,
          ...(targetDeviceId ? { target_device_id: targetDeviceId } : {}),
        }),
      }),
    );

    uploadId = start.upload_id;
    if (!uploadId) throw new Error("The server did not create an upload session.");

    chunkSize = Number(start.chunk_size) || chunkSize;
    chunkCount = Number.isInteger(start.chunks_expected)
      ? start.chunks_expected
      : Math.ceil(file.size / chunkSize);

    const map = loadResumeMap();
    map[key] = uploadId;
    saveResumeMap(map);
  }

  const lengthOf = (index) =>
    Math.min(chunkSize, file.size - index * chunkSize);

  let done = 0;
  have.forEach((index) => {
    done += lengthOf(index);
  });

  const resumed = have.size > 0;
  const startedAt = performance.now();
  let sentNow = 0;

  if (resumed) {
    setProgress(
      file.size ? (done / file.size) * 100 : 100,
      `${prefix}${file.name}: resuming…`,
    );
  }

  for (let index = 0; index < chunkCount; index++) {
    if (have.has(index)) continue;

    const offset = index * chunkSize;
    const chunk = file.slice(offset, Math.min(file.size, offset + chunkSize));

    await withRetry(() =>
      request(`/api/upload/chunk/${encodeURIComponent(uploadId)}/${index}`, {
        method: "PUT",
        body: chunk,
      }),
    );

    done += chunk.size;
    sentNow += chunk.size;

    const elapsed = Math.max((performance.now() - startedAt) / 1000, 0.001);
    const speed = sentNow / elapsed / 1024 / 1024;
    const percent = file.size ? (done / file.size) * 100 : 100;

    setProgress(
      percent,
      `${prefix}${file.name}: ${percent.toFixed(1)}% · ${humanSize(done)} of ${humanSize(file.size)} · ${speed.toFixed(2)} MB/s`,
    );
  }

  await withRetry(() =>
    request("/api/upload/finish", {
      method: "POST",
      body: JSON.stringify({ upload_id: uploadId }),
    }),
  );

  const finished = loadResumeMap();
  delete finished[key];
  saveResumeMap(finished);
}

function renderSelectedFiles(updateStatus = true) {
  const container = $("selected-files");
  if (!container) return;

  container.replaceChildren();

  if (!state.chosenFiles.length) {
    container.appendChild(makeEmpty("No files selected."));
    if ($("start-send")) $("start-send").disabled = true;
    return;
  }

  state.chosenFiles.forEach((file, index) => {
    const row = document.createElement("div");
    row.className = "selected-file";

    const icon = document.createElement("span");
    icon.className = "file-type-icon";
    icon.textContent = fileSymbol(file.name);

    const details = document.createElement("span");
    details.className = "file-details";

    const name = document.createElement("strong");
    name.textContent = file.name;

    const size = document.createElement("small");
    size.textContent = humanSize(file.size);

    details.append(name, size);

    const remove = makeButton("×", "remove-file", () => {
      state.chosenFiles.splice(index, 1);
      renderSelectedFiles();
    });

    row.append(icon, details, remove);
    container.appendChild(row);
  });

  if ($("start-send")) {
    $("start-send").disabled = !canSend() || state.busy;
  }

  if ($("send-status") && updateStatus && !state.busy) {
    const total = state.chosenFiles.reduce((sum, file) => sum + file.size, 0);
    $("send-status").textContent =
      `${state.chosenFiles.length} file(s) selected · ${humanSize(total)} total`;
  }
}

$("send-files")?.addEventListener("change", (event) => {
  state.chosenFiles = Array.from(event.target.files || []);
  renderSelectedFiles();
});

const dropZone = $("drop-zone");

if (dropZone) {
  ["dragenter", "dragover"].forEach((type) => {
    dropZone.addEventListener(type, (event) => {
      event.preventDefault();
      dropZone.classList.add("drag-over");
    });
  });

  ["dragleave", "drop"].forEach((type) => {
    dropZone.addEventListener(type, (event) => {
      event.preventDefault();
      dropZone.classList.remove("drag-over");
    });
  });

  dropZone.addEventListener("drop", (event) => {
    const files = Array.from(event.dataTransfer?.files || []);
    if (!files.length) return;

    state.chosenFiles = files;
    renderSelectedFiles();
  });

  dropZone.addEventListener("click", (event) => {
    if (event.target.closest("button, label, input")) return;
    $("send-files")?.click();
  });
}

$("start-send")?.addEventListener("click", async () => {
  if (state.busy || !state.chosenFiles.length) return;

  const targetId = $("send-target")?.value || "";

  if (isAdmin() && !targetId) {
    showToast("Choose a device first.", true);
    return;
  }

  if (!canSend()) {
    showToast("This device is not allowed to send files.", true);
    return;
  }

  state.busy = true;
  if ($("start-send")) $("start-send").disabled = true;
  if ($("send-files")) $("send-files").disabled = true;

  try {
    const files = [...state.chosenFiles];

    for (let i = 0; i < files.length; i++) {
      await uploadOneFile(files[i], targetId, i + 1, files.length);
    }

    setProgress(100, "All transfers completed successfully.");

    state.chosenFiles = [];
    if ($("send-files")) $("send-files").value = "";

    state.busy = false;
    renderSelectedFiles();
    if ($("send-status"))
      $("send-status").textContent = "All transfers completed successfully.";

    await refreshAll(true);
    showToast("Transfer completed successfully.");
  } catch (error) {
    if ($("send-status"))
      $("send-status").textContent =
        `Transfer stopped: ${error.message}. Pick the same file again to resume.`;
    showToast(`Transfer stopped: ${error.message}`, true);
  } finally {
    state.busy = false;
    if ($("send-files")) $("send-files").disabled = false;
    // Refresh the button state only; keep whatever the status line says
    // (a failure message must stay visible so the user knows to retry).
    if (state.chosenFiles.length) renderSelectedFiles(false);
  }
});

/* ---------- install-as-app tip ---------- */

function isStandalone() {
  return (
    window.navigator.standalone === true ||
    (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches)
  );
}

function updateInstallTip() {
  const tip = $("install-tip");
  if (!tip) return;

  const show =
    state.role === "device" &&
    !isStandalone() &&
    storageGet(localStorage, "rift_tip_dismissed") !== "1";

  tip.classList.toggle("hidden", !show);

  const text = $("install-tip-text");
  if (text && show) {
    text.textContent = /iPhone|iPad/i.test(navigator.userAgent)
      ? "In Safari, tap the Share button, then \"Add to Home Screen\". It opens full screen like an app. The home-screen app keeps its own pairing, so type the pairing code from the PC once inside it."
      : "In Chrome, open the ⋮ menu and choose \"Install app\" or \"Add to Home screen\". If the PC's address changes (for example on a new hotspot), open the new address once and add it again.";
  }
}

$("dismiss-tip")?.addEventListener("click", () => {
  storageSet(localStorage, "rift_tip_dismissed", "1");
  updateInstallTip();
});

/* ---------- start-up ---------- */

async function initialize() {
  const oldToken = new URLSearchParams(location.search).get("token");
  if (oldToken) history.replaceState({}, "", location.pathname);

  const info = await request("/api/info", { headers: {} });
  state.info = info;
  state.chunkSize = Number(info.chunk_size) || state.chunkSize;

  const pairingCode = new URLSearchParams(location.search).get("pair");
  if (pairingCode) {
    await beginPairing(pairingCode);
    return;
  }

  if (isLoopback() && !state.adminToken) {
    await bootstrapAdmin();
  }

  state.role = await loadIdentity();
  applyRole();

  const address = `${info.ip || location.hostname}:${info.port || 8765}`;
  setConnection(
    state.role === "admin"
      ? "PC admin"
      : state.role === "device"
        ? "Device paired"
        : "Not paired",
    address,
  );

  if (state.role === "guest") {
    if ($("stat-devices")) $("stat-devices").textContent = "0";
    if ($("stat-files")) $("stat-files").textContent = "0";
    if ($("stat-ip")) $("stat-ip").textContent = address;
    if ($("start-send")) $("start-send").disabled = true;

    setNotice(
      isLoopback()
        ? "Could not unlock the PC dashboard. Restart RiftTransfer and reload this page."
        : "This device is not paired. Scan the QR code on the PC, or type its pairing code below.",
      isLoopback(),
    );
    return;
  }

  setNotice("");
  await refreshAll(true);

  if (state.role === "admin") {
    generatePairingQR(true);
  }

  // Keep things fresh while the page is open, and pause while it is hidden.
  window.setInterval(async () => {
    if (document.hidden || state.busy) return;
    try {
      await refreshAll(false);
    } catch (error) {
      console.warn("Background refresh failed:", error.message);
    }
  }, 5000);

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) refreshAll(false).catch(() => {});
  });
}

renderSelectedFiles();
showPage("home");

// Inside the Android app, let the person point it at a different PC.
if (window.RiftApp && $("change-pc")) {
  $("change-pc").classList.remove("hidden");
  $("change-pc").addEventListener("click", (event) => {
    event.preventDefault();
    window.RiftApp.changeServer();
  });
}

initialize().catch((error) => {
  console.error(error);
  setConnection("Connection error", "Check that the PC server is running");
  setNotice(
    `Could not reach RiftTransfer: ${error.message}. Make sure the PC app is running and both devices are on the same Wi-Fi.`,
    true,
  );
  showToast(error.message, true);
});
