const state = {
  user: null,
  inspections: [],
  dashboard: null,
  users: []
};

const $ = id => document.getElementById(id);

const fields = [
  "inspectionId", "renewalSourceId", "itemName", "tagNumber", "serialNumber", "equipmentType", "rig", "location",
  "responsibleDepartment", "inspectionDate", "expiryDate", "certificateNo", "inspector", "owner", "status", "removalReason", "notes"
];

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options
  });
  const data = response.headers.get("content-type")?.includes("application/json") ? await response.json() : null;
  if (!response.ok) throw new Error(data?.error || "Request failed");
  return data;
}

function show(view) {
  $("loginView").classList.toggle("hidden", view !== "login");
  $("mainView").classList.toggle("hidden", view === "login");
}

async function bootstrap() {
  const { user } = await api("/api/me");
  state.user = user;
  show("main");
  updateAuthUi();
  await refresh();
}

async function refresh() {
  const [dashboard, inspections] = await Promise.all([
    api("/api/dashboard"),
    api("/api/inspections")
  ]);
  state.dashboard = dashboard;
  state.inspections = inspections.items;
  if (isAdmin()) await refreshUsers();
  renderDashboard();
  renderRecords();
}

async function refreshUsers() {
  const data = await api("/api/users");
  state.users = data.users;
  renderUsers();
}

function isAdmin() {
  return state.user?.role === "admin";
}

function renderDashboard() {
  const s = state.dashboard.summary;
  $("metrics").innerHTML = [
    ["Total", s.total],
    ["Active", s.active],
    ["Valid", s.valid],
    ["Expiring", s.expiring],
    ["Expired", s.expired],
    ["Removed", s.removed || s.closed || 0]
  ].map(([label, value]) => `<div class="metric"><strong>${value}</strong><span>${label}</span></div>`).join("");

  $("upcomingList").innerHTML = state.dashboard.upcoming.length
    ? state.dashboard.upcoming.map(item => `
      <div class="list-item">
        <div>
          <strong>${escapeHtml(item.itemName)}</strong>
          <div class="muted">${escapeHtml(item.serialNumber)} · ${escapeHtml(item.responsibleDepartment || "No department")}</div>
        </div>
        <span class="tag state-${item.state}">${statusText(item)}</span>
      </div>`).join("")
    : `<p class="muted">No active inspection alerts within ${state.dashboard.alertDaysBefore} days.</p>`;

  const rows = [
    ["Locations tracked", state.dashboard.byLocation.length],
    ["Equipment types", state.dashboard.byType.length],
    ["Alert window", `${state.dashboard.alertDaysBefore} days`]
  ];
  $("reportSnapshot").innerHTML = rows.map(([label, value]) => `
    <div class="snapshot-row"><span>${label}</span><strong>${value}</strong></div>
  `).join("");
}

function renderRecords() {
  const query = $("searchInput").value.trim().toLowerCase();
  const filter = $("statusFilter").value;
  const items = state.inspections.filter(item => {
    const searchable = [item.itemName, item.tagNumber, item.serialNumber, item.responsibleDepartment, item.location, item.equipmentType, item.rig].join(" ").toLowerCase();
    return (!query || searchable.includes(query)) && (filter === "all" || item.state === filter);
  });

  $("recordsBody").innerHTML = items.length ? items.map(item => `
    <tr>
      <td>
        <strong>${escapeHtml(item.itemName)}</strong>
        <div class="muted">${escapeHtml(item.equipmentType || "No type")} · Tag: ${escapeHtml(item.tagNumber || "N/A")}</div>
      </td>
      <td>${escapeHtml(item.serialNumber)}</td>
      <td>${escapeHtml(item.responsibleDepartment || "Unassigned")}</td>
      <td>${escapeHtml(item.location)}<div class="muted">${escapeHtml(item.rig || "")}</div></td>
      <td>${escapeHtml(item.expiryDate)}<div class="muted">${item.daysRemaining} days</div></td>
      <td>${certificateLink(item)}</td>
      <td><span class="tag state-${item.state}">${statusText(item)}</span></td>
      <td>
        <div class="row-actions">
          ${state.user ? `<button class="secondary" type="button" onclick="editInspection('${item.id}')">Edit</button>` : `<span class="muted">View only</span>`}
          ${state.user && item.state === "expired" ? `<button class="secondary" type="button" onclick="renewInspection('${item.id}')">Inspection completed</button>` : ""}
          ${state.user && !isRemoved(item) ? `<button class="secondary" type="button" onclick="removeInspection('${item.id}')">Remove</button>` : ""}
        </div>
      </td>
    </tr>
  `).join("") : `<tr><td colspan="8" class="muted">No records match the current filters.</td></tr>`;
}

function certificateLink(item) {
  if (!item.certificateUrl) return `<span class="muted">No file</span>`;
  const label = item.certificateOriginalName || "Open certificate";
  return `<a class="table-link" href="${item.certificateUrl}" target="_blank" rel="noopener">${escapeHtml(label)}</a>`;
}

function statusText(item) {
  if (item.state === "removed") return "Removed";
  if (item.state === "expired") return `Expired ${Math.abs(item.daysRemaining)}d`;
  if (item.state === "expiring") return `Due in ${item.daysRemaining}d`;
  return "Valid";
}

function isRemoved(item) {
  return item.state === "removed" || item.status === "removed" || item.status === "closed";
}

function renderUsers() {
  $("usersBody").innerHTML = state.users.length ? state.users.map(user => `
    <tr>
      <td>${escapeHtml(user.name)}</td>
      <td>${escapeHtml(user.email)}</td>
      <td>${escapeHtml(user.department || "Unassigned")}</td>
      <td>${escapeHtml(user.role)}</td>
      <td><span class="tag ${user.active ? "state-valid" : "state-removed"}">${user.active ? "Active" : "Disabled"}</span></td>
      <td>
        <div class="row-actions">
          <button class="secondary" type="button" onclick="editUser('${user.id}')">Edit</button>
          <button class="secondary" type="button" onclick="resetUserPassword('${user.id}')">Password</button>
        </div>
      </td>
    </tr>
  `).join("") : `<tr><td colspan="6" class="muted">No users found.</td></tr>`;
}

async function getFormData() {
  const data = {};
  for (const field of fields) data[field] = $(field).value;
  const file = $("certificateUpload").files[0];
  if (file) data.certificateUpload = await readFileAsDataUrl(file);
  return data;
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ name: file.name, type: file.type, data: reader.result });
    reader.onerror = () => reject(new Error("Could not read certificate file"));
    reader.readAsDataURL(file);
  });
}

function setFormData(item = {}) {
  $("inspectionId").value = item.id || "";
  $("renewalSourceId").value = item.renewalSourceId || "";
  for (const field of fields.filter(field => field !== "inspectionId" && field !== "renewalSourceId")) {
    $(field).value = item[field] || "";
  }
  $("removalReason").value = item.removalReason || item.closeReason || "";
  $("status").value = item.status === "closed" ? "removed" : item.status || "active";
  $("certificateUpload").value = "";
  $("currentCertificate").innerHTML = item.certificateUrl
    ? `Current certificate: <a href="${item.certificateUrl}" target="_blank" rel="noopener">${escapeHtml(item.certificateOriginalName || "Open certificate")}</a>`
    : item.renewalSourceId ? "Upload the renewed inspection certificate." : "No certificate uploaded yet.";
  $("formTitle").textContent = item.renewalSourceId ? "Renew inspection" : item.id ? "Edit inspection" : "New inspection";
  $("cancelEditButton").classList.toggle("hidden", !item.id && !item.renewalSourceId);
}

function resetForm() {
  $("inspectionForm").reset();
  setFormData();
  const today = new Date().toISOString().slice(0, 10);
  $("inspectionDate").value = today;
  $("formMessage").textContent = "";
}

function resetUserForm() {
  $("userForm").reset();
  $("userId").value = "";
  $("userDepartment").value = "";
  $("userRole").value = "user";
  $("userActive").value = "true";
  $("userPassword").placeholder = "Required for new users";
  $("userPassword").required = true;
  $("userMessage").textContent = "";
}

window.editInspection = id => {
  if (!state.user) {
    show("login");
    return;
  }
  const item = state.inspections.find(candidate => candidate.id === id);
  if (!item) return;
  setFormData(item);
  window.scrollTo({ top: 0, behavior: "smooth" });
};

window.renewInspection = id => {
  if (!state.user) {
    show("login");
    return;
  }
  const item = state.inspections.find(candidate => candidate.id === id);
  if (!item) return;
  setFormData({
    id: item.id,
    itemName: item.itemName,
    tagNumber: item.tagNumber,
    serialNumber: item.serialNumber,
    equipmentType: item.equipmentType,
    rig: item.rig,
    location: item.location,
    responsibleDepartment: item.responsibleDepartment,
    owner: item.owner,
    status: "active",
    renewalSourceId: item.id
  });
  $("inspectionDate").value = new Date().toISOString().slice(0, 10);
  $("expiryDate").value = "";
  $("certificateNo").value = "";
  $("inspector").value = "";
  $("notes").value = "";
  $("formMessage").textContent = "Enter the renewed inspection details. Equipment identity fields are already carried forward.";
  window.scrollTo({ top: 0, behavior: "smooth" });
};

window.removeInspection = async id => {
  if (!state.user) return show("login");
  const item = state.inspections.find(candidate => candidate.id === id);
  if (!item || !confirm(`Remove ${item.serialNumber} - ${item.itemName}? Alerts will stop for this item.`)) return;
  await api(`/api/inspections/${id}`, { method: "DELETE" });
  await refresh();
};

window.editUser = id => {
  const user = state.users.find(candidate => candidate.id === id);
  if (!user) return;
  $("userId").value = user.id;
  $("userName").value = user.name;
  $("userEmail").value = user.email;
  $("userDepartment").value = user.department || "";
  $("userRole").value = user.role;
  $("userActive").value = String(user.active);
  $("userPassword").value = "";
  $("userPassword").required = false;
  $("userPassword").placeholder = "Use Password button to reset";
  $("userMessage").textContent = "";
};

window.resetUserPassword = async id => {
  const user = state.users.find(candidate => candidate.id === id);
  if (!user) return;
  const password = prompt(`New password for ${user.email}`);
  if (!password) return;
  try {
    await api(`/api/users/${id}/password`, {
      method: "POST",
      body: JSON.stringify({ password })
    });
    $("userMessage").textContent = "Password updated.";
  } catch (error) {
    $("userMessage").textContent = error.message;
  }
};

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#039;"
  }[char]));
}

$("loginForm").addEventListener("submit", async event => {
  event.preventDefault();
  $("loginMessage").textContent = "";
  try {
    const { user } = await api("/api/login", {
      method: "POST",
      body: JSON.stringify({ email: $("loginEmail").value, password: $("loginPassword").value })
    });
    state.user = user;
    show("main");
    updateAuthUi();
    await refresh();
  } catch (error) {
    $("loginMessage").textContent = error.message;
  }
});

$("logoutButton").addEventListener("click", async () => {
  await api("/api/logout", { method: "POST" });
  state.user = null;
  state.users = [];
  resetForm();
  resetUserForm();
  updateAuthUi();
  await refresh();
});

$("inspectionForm").addEventListener("submit", async event => {
  event.preventDefault();
  if (!state.user) return show("login");
  const data = await getFormData();
  const id = data.inspectionId;
  delete data.inspectionId;
  try {
    if (id) {
      await api(`/api/inspections/${id}`, { method: "PUT", body: JSON.stringify(data) });
      $("formMessage").textContent = data.renewalSourceId ? "Inspection renewed." : "Inspection updated.";
    } else {
      await api("/api/inspections", { method: "POST", body: JSON.stringify(data) });
      $("formMessage").textContent = "Inspection saved.";
    }
    resetForm();
    await refresh();
  } catch (error) {
    $("formMessage").textContent = error.message;
  }
});

$("cancelEditButton").addEventListener("click", resetForm);
$("searchInput").addEventListener("input", renderRecords);
$("statusFilter").addEventListener("change", renderRecords);
$("loginButton").addEventListener("click", () => show("login"));
$("sideLoginButton").addEventListener("click", () => show("login"));
$("viewOnlyButton").addEventListener("click", () => show("main"));
$("usersButton").addEventListener("click", async () => {
  $("userManagement").classList.toggle("hidden");
  if (!$("userManagement").classList.contains("hidden")) await refreshUsers();
});
$("cancelUserEditButton").addEventListener("click", resetUserForm);
$("userForm").addEventListener("submit", async event => {
  event.preventDefault();
  if (!isAdmin()) return;
  const id = $("userId").value;
  const payload = {
    name: $("userName").value,
    email: $("userEmail").value,
    department: $("userDepartment").value,
    role: $("userRole").value,
    active: $("userActive").value === "true"
  };
  if (!id) payload.password = $("userPassword").value;
  try {
    if (id) {
      await api(`/api/users/${id}`, { method: "PUT", body: JSON.stringify(payload) });
      $("userMessage").textContent = "User updated.";
    } else {
      await api("/api/users", { method: "POST", body: JSON.stringify(payload) });
      $("userMessage").textContent = "User created.";
    }
    resetUserForm();
    await refreshUsers();
  } catch (error) {
    $("userMessage").textContent = error.message;
  }
});

function updateAuthUi() {
  $("viewerNotice").classList.toggle("hidden", Boolean(state.user));
  $("editorContent").classList.toggle("hidden", !state.user);
  $("loginButton").classList.toggle("hidden", Boolean(state.user));
  $("logoutButton").classList.toggle("hidden", !state.user);
  $("usersButton").classList.toggle("hidden", !isAdmin());
  if (!isAdmin()) $("userManagement").classList.add("hidden");
}

resetForm();
resetUserForm();
bootstrap().catch(error => {
  console.error(error);
  show("main");
  updateAuthUi();
});
