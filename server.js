const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const net = require("net");
const tls = require("tls");

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "127.0.0.1";
const DATA_DIR = path.join(__dirname, "data");
const DB_PATH = path.join(DATA_DIR, "db.json");
const CERT_DIR = path.join(DATA_DIR, "certificates");
const PUBLIC_DIR = path.join(__dirname, "public");
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

const DEFAULT_ADMIN_EMAIL = process.env.ADMIN_EMAIL || "admin@rig.local";
const DEFAULT_ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "ChangeMe123!";
const ALERT_DAYS_BEFORE = Number(process.env.ALERT_DAYS_BEFORE || 30);
const ALERT_CHECK_INTERVAL_MINUTES = Number(process.env.ALERT_CHECK_INTERVAL_MINUTES || 60);

const sessions = new Map();

const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg"
};

function ensureDatabase() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(CERT_DIR)) fs.mkdirSync(CERT_DIR, { recursive: true });
  if (!fs.existsSync(DB_PATH)) {
    const admin = createUser(DEFAULT_ADMIN_EMAIL, DEFAULT_ADMIN_PASSWORD, "Administrator");
    writeDb({
      users: [admin],
      inspections: [],
      alertLog: [],
      auditLog: [{
        id: crypto.randomUUID(),
        at: new Date().toISOString(),
        action: "system.init",
        detail: `Default admin created for ${DEFAULT_ADMIN_EMAIL}`
      }]
    });
  }
}

function readDb() {
  ensureDatabase();
  return JSON.parse(fs.readFileSync(DB_PATH, "utf8"));
}

function writeDb(db) {
  fs.writeFileSync(DB_PATH, JSON.stringify(db, null, 2));
}

function createUser(email, password, name, role = "admin", department = "") {
  const salt = crypto.randomBytes(16).toString("hex");
  return {
    id: crypto.randomUUID(),
    email: email.toLowerCase(),
    name,
    department: String(department || "").trim(),
    role: role === "admin" ? "admin" : "user",
    active: true,
    salt,
    passwordHash: hashPassword(password, salt),
    createdAt: new Date().toISOString()
  };
}

function hashPassword(password, salt) {
  return crypto.pbkdf2Sync(password, salt, 120000, 32, "sha256").toString("hex");
}

function verifyPassword(user, password) {
  const hash = hashPassword(password, user.salt);
  return crypto.timingSafeEqual(Buffer.from(hash, "hex"), Buffer.from(user.passwordHash, "hex"));
}

function parseCookies(req) {
  const cookies = {};
  const header = req.headers.cookie || "";
  for (const part of header.split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key) cookies[key] = decodeURIComponent(value.join("="));
  }
  return cookies;
}

function getCurrentUser(req) {
  const sessionId = parseCookies(req).session;
  if (!sessionId) return null;
  const session = sessions.get(sessionId);
  if (!session || session.expiresAt < Date.now()) {
    sessions.delete(sessionId);
    return null;
  }
  session.expiresAt = Date.now() + SESSION_TTL_MS;
  return session.user;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body)
  });
  res.end(body);
}

function sendText(res, status, contentType, body, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": Buffer.byteLength(body),
    ...extraHeaders
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", chunk => {
      body += chunk;
      if (body.length > 20_000_000) {
        req.destroy();
        reject(new Error("Request body too large"));
      }
    });
    req.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
  });
}

function requireAuth(req, res) {
  const user = getCurrentUser(req);
  if (!user) sendJson(res, 401, { error: "Login required" });
  return user;
}

function requireAdmin(req, res) {
  const user = requireAuth(req, res);
  if (!user) return null;
  if (user.role !== "admin") {
    sendJson(res, 403, { error: "Admin access required" });
    return null;
  }
  return user;
}

function publicUser(user) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    department: user.department || "",
    role: user.role || "user",
    active: user.active !== false,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt
  };
}

function normalizeUser(input, existing = {}) {
  const email = String(input.email || "").trim().toLowerCase();
  const name = String(input.name || "").trim();
  const department = String(input.department || "").trim();
  if (!email) throw new Error("Email is required");
  if (!name) throw new Error("Name is required");
  if (!department) throw new Error("Department is required");
  return {
    ...existing,
    email,
    name,
    department,
    role: input.role === "admin" ? "admin" : "user",
    active: input.active === false ? false : true,
    updatedAt: new Date().toISOString()
  };
}

function assertUniqueUserEmail(db, email, currentId = "") {
  const duplicate = db.users.find(user => user.id !== currentId && user.email === email);
  if (duplicate) throw new Error(`Email ${email} already exists`);
}

function ensureActiveAdminRemains(db) {
  const activeAdmins = db.users.filter(user => (user.role || "user") === "admin" && user.active !== false);
  if (!activeAdmins.length) throw new Error("At least one active admin user is required");
}

function updateSessionsForUser(userRecord) {
  for (const session of sessions.values()) {
    if (session.user.id === userRecord.id) {
      session.user = publicUser(userRecord);
    }
  }
}

function normalizeInspection(input, existing = {}) {
  const required = ["itemName", "serialNumber", "responsibleDepartment", "location", "inspectionDate", "expiryDate"];
  for (const field of required) {
    if (!String(input[field] || "").trim()) throw new Error(`${field} is required`);
  }
  const expiry = new Date(input.expiryDate);
  const inspected = new Date(input.inspectionDate);
  if (Number.isNaN(expiry.getTime()) || Number.isNaN(inspected.getTime())) {
    throw new Error("Inspection date and expiry date must be valid dates");
  }
  return {
    ...existing,
    itemName: String(input.itemName).trim(),
    equipmentType: String(input.equipmentType || "").trim(),
    tagNumber: String(input.tagNumber || "").trim(),
    serialNumber: String(input.serialNumber || "").trim(),
    rig: String(input.rig || "").trim(),
    location: String(input.location).trim(),
    certificateNo: String(input.certificateNo || "").trim(),
    inspectionDate: toDateOnly(inspected),
    expiryDate: toDateOnly(expiry),
    inspector: String(input.inspector || "").trim(),
    owner: String(input.owner || "").trim(),
    responsibleDepartment: String(input.responsibleDepartment || existing.responsibleDepartment || "").trim(),
    status: input.status === "closed" || input.status === "removed" ? "removed" : "active",
    notes: String(input.notes || "").trim(),
    removalReason: String(input.removalReason || input.closeReason || existing.removalReason || existing.closeReason || "").trim(),
    updatedAt: new Date().toISOString()
  };
}

function assertUniqueSerial(db, serialNumber, currentId = "") {
  const serial = String(serialNumber || "").trim().toLowerCase();
  if (!serial) return;
  const duplicate = db.inspections.find(item =>
    item.id !== currentId &&
    String(item.serialNumber || "").trim().toLowerCase() === serial
  );
  if (duplicate) {
    throw new Error(`Serial number ${serialNumber} already exists for ${duplicate.itemName || "another item"}`);
  }
}

function itemLabel(item) {
  return `${item.serialNumber || "No serial"} ${item.itemName}`;
}

function inspectionHistoryEntry(item, action) {
  return {
    id: crypto.randomUUID(),
    action,
    at: new Date().toISOString(),
    inspectionDate: item.inspectionDate,
    expiryDate: item.expiryDate,
    certificateNo: item.certificateNo || "",
    certificateFile: item.certificateFile || "",
    certificateOriginalName: item.certificateOriginalName || "",
    certificateMime: item.certificateMime || "",
    inspector: item.inspector || "",
    responsibleDepartment: item.responsibleDepartment || "",
    notes: item.notes || "",
    state: inspectionState(item)
  };
}

function saveCertificateUpload(upload, existing = {}) {
  if (!upload || !upload.data) {
    return {
      certificateFile: existing.certificateFile,
      certificateOriginalName: existing.certificateOriginalName,
      certificateMime: existing.certificateMime,
      certificateSize: existing.certificateSize,
      certificateUploadedAt: existing.certificateUploadedAt
    };
  }

  const originalName = String(upload.name || "certificate").replace(/[^\w.\- ]/g, "").trim() || "certificate";
  const mime = String(upload.type || "application/octet-stream");
  const allowed = new Set(["application/pdf", "image/jpeg", "image/png"]);
  if (!allowed.has(mime)) throw new Error("Certificate must be a PDF, JPG, or PNG file");

  const base64 = String(upload.data).includes(",") ? String(upload.data).split(",").pop() : String(upload.data);
  const buffer = Buffer.from(base64, "base64");
  if (!buffer.length) throw new Error("Certificate upload is empty");
  if (buffer.length > 15 * 1024 * 1024) throw new Error("Certificate upload must be 15 MB or smaller");

  const ext = mime === "application/pdf" ? ".pdf" : mime === "image/png" ? ".png" : ".jpg";
  const storedName = `${crypto.randomUUID()}${ext}`;
  fs.writeFileSync(path.join(CERT_DIR, storedName), buffer);

  return {
    certificateFile: storedName,
    certificateOriginalName: originalName,
    certificateMime: mime,
    certificateSize: buffer.length,
    certificateUploadedAt: new Date().toISOString()
  };
}

function publicInspection(item) {
  return {
    ...item,
    certificateUrl: item.certificateFile ? `/api/certificates/${item.id}` : "",
    daysRemaining: daysUntil(item.expiryDate),
    state: inspectionState(item)
  };
}

function toDateOnly(date) {
  return date.toISOString().slice(0, 10);
}

function daysUntil(dateString) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const target = new Date(`${dateString}T00:00:00`);
  return Math.ceil((target - today) / 86400000);
}

function inspectionState(item) {
  if (item.status === "closed" || item.status === "removed") return "removed";
  const days = daysUntil(item.expiryDate);
  if (days < 0) return "expired";
  if (days <= ALERT_DAYS_BEFORE) return "expiring";
  return "valid";
}

function buildDashboard(inspections) {
  const active = inspections.filter(item => item.status !== "closed" && item.status !== "removed");
  const summary = {
    total: inspections.length,
    active: active.length,
    valid: active.filter(item => inspectionState(item) === "valid").length,
    expiring: active.filter(item => inspectionState(item) === "expiring").length,
    expired: active.filter(item => inspectionState(item) === "expired").length,
    removed: inspections.filter(item => item.status === "closed" || item.status === "removed").length
  };
  const upcoming = active
    .map(item => ({ ...item, daysRemaining: daysUntil(item.expiryDate), state: inspectionState(item) }))
    .filter(item => item.state !== "valid")
    .sort((a, b) => a.daysRemaining - b.daysRemaining)
    .slice(0, 12);
  const byLocation = groupCount(active, "location");
  const byType = groupCount(active, "equipmentType");
  return { summary, upcoming, byLocation, byType, alertDaysBefore: ALERT_DAYS_BEFORE };
}

function groupCount(items, field) {
  const counts = new Map();
  for (const item of items) {
    const key = item[field] || "Unspecified";
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return [...counts.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);
}

function csvEscape(value) {
  const text = String(value ?? "");
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function buildCsv(inspections) {
  const headers = [
    "Item Name", "Serial Number", "Tag Number", "Type", "Rig", "Location", "Responsible Department", "Certificate",
    "Certificate File", "Inspection Date", "Expiry Date", "Days Remaining", "Status", "Inspector", "Owner", "Notes"
  ];
  const rows = inspections.map(item => [
    item.itemName, item.serialNumber, item.tagNumber, item.equipmentType, item.rig, item.location, item.responsibleDepartment || "",
    item.certificateNo, item.certificateOriginalName || "", item.inspectionDate, item.expiryDate, daysUntil(item.expiryDate),
    inspectionState(item), item.inspector, item.owner, item.notes
  ]);
  return [headers, ...rows].map(row => row.map(csvEscape).join(",")).join("\n");
}

function audit(db, user, action, detail) {
  db.auditLog.unshift({
    id: crypto.randomUUID(),
    at: new Date().toISOString(),
    user: user ? user.email : "system",
    action,
    detail
  });
  db.auditLog = db.auditLog.slice(0, 500);
}

async function handleApi(req, res, pathname) {
  try {
    if (req.method === "POST" && pathname === "/api/login") {
      const body = await readBody(req);
      const db = readDb();
      const user = db.users.find(candidate => candidate.email === String(body.email || "").toLowerCase());
      if (!user || user.active === false || !verifyPassword(user, String(body.password || ""))) {
        return sendJson(res, 401, { error: "Invalid email or password" });
      }
      const sessionId = crypto.randomUUID();
      sessions.set(sessionId, {
        user: publicUser(user),
        expiresAt: Date.now() + SESSION_TTL_MS
      });
      res.setHeader("Set-Cookie", `session=${encodeURIComponent(sessionId)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=43200`);
      return sendJson(res, 200, { user: publicUser(user) });
    }

    if (req.method === "POST" && pathname === "/api/logout") {
      const sessionId = parseCookies(req).session;
      if (sessionId) sessions.delete(sessionId);
      res.setHeader("Set-Cookie", "session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0");
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "GET" && pathname === "/api/me") {
      return sendJson(res, 200, { user: getCurrentUser(req) });
    }

    if (req.method === "GET" && pathname === "/api/dashboard") {
      const db = readDb();
      return sendJson(res, 200, buildDashboard(db.inspections));
    }

    if (req.method === "GET" && pathname === "/api/inspections") {
      const db = readDb();
      const items = db.inspections.map(publicInspection).sort((a, b) => a.daysRemaining - b.daysRemaining);
      return sendJson(res, 200, { items });
    }

    const certificateMatch = pathname.match(/^\/api\/certificates\/([^/]+)$/);
    if (certificateMatch && req.method === "GET") {
      const db = readDb();
      const item = db.inspections.find(candidate => candidate.id === certificateMatch[1]);
      if (!item || !item.certificateFile) return sendText(res, 404, "text/plain; charset=utf-8", "Certificate not found");
      const filePath = path.normalize(path.join(CERT_DIR, item.certificateFile));
      if (!filePath.startsWith(CERT_DIR)) return sendText(res, 403, "text/plain; charset=utf-8", "Forbidden");
      return fs.readFile(filePath, (error, data) => {
        if (error) return sendText(res, 404, "text/plain; charset=utf-8", "Certificate not found");
        sendText(res, 200, item.certificateMime || mimeTypes[path.extname(filePath)] || "application/octet-stream", data, {
          "Content-Disposition": `inline; filename="${(item.certificateOriginalName || "certificate").replace(/"/g, "")}"`
        });
      });
    }

    if (req.method === "GET" && pathname === "/api/report.csv") {
      const db = readDb();
      const csv = buildCsv(db.inspections);
      return sendText(res, 200, "text/csv; charset=utf-8", csv, {
        "Content-Disposition": `attachment; filename="inspection-report-${toDateOnly(new Date())}.csv"`
      });
    }

    if (pathname === "/api/users" && req.method === "GET") {
      const admin = requireAdmin(req, res);
      if (!admin) return;
      const db = readDb();
      return sendJson(res, 200, { users: db.users.map(publicUser).sort((a, b) => a.email.localeCompare(b.email)) });
    }

    if (pathname === "/api/users" && req.method === "POST") {
      const admin = requireAdmin(req, res);
      if (!admin) return;
      const body = await readBody(req);
      const password = String(body.password || "");
      if (password.length < 8) throw new Error("Password must be at least 8 characters");
      const db = readDb();
      const user = normalizeUser(body);
      assertUniqueUserEmail(db, user.email);
      const created = createUser(user.email, password, user.name, user.role, user.department);
      created.active = user.active;
      created.updatedAt = new Date().toISOString();
      db.users.push(created);
      audit(db, admin, "user.create", created.email);
      writeDb(db);
      return sendJson(res, 201, { user: publicUser(created) });
    }

    const userMatch = pathname.match(/^\/api\/users\/([^/]+)$/);
    if (userMatch && req.method === "PUT") {
      const admin = requireAdmin(req, res);
      if (!admin) return;
      const id = userMatch[1];
      const body = await readBody(req);
      const db = readDb();
      const index = db.users.findIndex(user => user.id === id);
      if (index === -1) return sendJson(res, 404, { error: "User not found" });
      const updated = normalizeUser(body, db.users[index]);
      assertUniqueUserEmail(db, updated.email, id);
      db.users[index] = updated;
      ensureActiveAdminRemains(db);
      updateSessionsForUser(updated);
      audit(db, admin, "user.update", updated.email);
      writeDb(db);
      return sendJson(res, 200, { user: publicUser(updated) });
    }

    const passwordMatch = pathname.match(/^\/api\/users\/([^/]+)\/password$/);
    if (passwordMatch && req.method === "POST") {
      const admin = requireAdmin(req, res);
      if (!admin) return;
      const id = passwordMatch[1];
      const body = await readBody(req);
      const password = String(body.password || "");
      if (password.length < 8) throw new Error("Password must be at least 8 characters");
      const db = readDb();
      const userRecord = db.users.find(user => user.id === id);
      if (!userRecord) return sendJson(res, 404, { error: "User not found" });
      userRecord.salt = crypto.randomBytes(16).toString("hex");
      userRecord.passwordHash = hashPassword(password, userRecord.salt);
      userRecord.updatedAt = new Date().toISOString();
      audit(db, admin, "user.password_reset", userRecord.email);
      writeDb(db);
      return sendJson(res, 200, { user: publicUser(userRecord) });
    }

    const user = requireAuth(req, res);
    if (!user) return;

    if (req.method === "POST" && pathname === "/api/inspections") {
      const body = await readBody(req);
      const db = readDb();
      const item = normalizeInspection(body);
      assertUniqueSerial(db, item.serialNumber);
      Object.assign(item, saveCertificateUpload(body.certificateUpload));
      item.id = crypto.randomUUID();
      item.createdAt = new Date().toISOString();
      item.createdBy = user.email;
      if (item.status === "removed") item.removedAt = new Date().toISOString();
      db.inspections.unshift(item);
      audit(db, user, "inspection.create", itemLabel(item));
      writeDb(db);
      return sendJson(res, 201, { item: publicInspection(item) });
    }

    const match = pathname.match(/^\/api\/inspections\/([^/]+)$/);
    if (match && req.method === "PUT") {
      const id = match[1];
      const body = await readBody(req);
      const db = readDb();
      const index = db.inspections.findIndex(item => item.id === id);
      if (index === -1) return sendJson(res, 404, { error: "Inspection not found" });
      const previous = db.inspections[index];
      const item = normalizeInspection(body, previous);
      assertUniqueSerial(db, item.serialNumber, previous.id);
      if (body.renewalSourceId === previous.id) {
        item.inspectionHistory = [
          inspectionHistoryEntry(previous, "renewed"),
          ...(previous.inspectionHistory || [])
        ].slice(0, 50);
        item.status = "active";
        item.removalReason = "";
        delete item.closedAt;
        delete item.removedAt;
      }
      Object.assign(item, saveCertificateUpload(body.certificateUpload, previous));
      if (item.status === "removed" && previous.status !== "closed" && previous.status !== "removed") item.removedAt = new Date().toISOString();
      if (item.status === "active") {
        delete item.closedAt;
        delete item.removedAt;
        item.closeReason = "";
        item.removalReason = "";
      }
      db.inspections[index] = item;
      audit(db, user, "inspection.update", itemLabel(item));
      writeDb(db);
      return sendJson(res, 200, { item: publicInspection(item) });
    }

    if (match && req.method === "DELETE") {
      const id = match[1];
      const db = readDb();
      const item = db.inspections.find(candidate => candidate.id === id);
      if (!item) return sendJson(res, 404, { error: "Inspection not found" });
      item.status = "removed";
      item.removedAt = new Date().toISOString();
      item.removalReason = "Removed from dashboard";
      item.updatedAt = new Date().toISOString();
      audit(db, user, "inspection.remove", itemLabel(item));
      writeDb(db);
      return sendJson(res, 200, { item: publicInspection(item) });
    }

    sendJson(res, 404, { error: "API route not found" });
  } catch (error) {
    sendJson(res, 400, { error: error.message || "Request failed" });
  }
}

function serveStatic(req, res, pathname) {
  const requested = pathname === "/" ? "/index.html" : pathname;
  const filePath = path.normalize(path.join(PUBLIC_DIR, requested));
  if (!filePath.startsWith(PUBLIC_DIR)) return sendText(res, 403, "text/plain; charset=utf-8", "Forbidden");
  fs.readFile(filePath, (error, data) => {
    if (error) return sendText(res, 404, "text/plain; charset=utf-8", "Not found");
    sendText(res, 200, mimeTypes[path.extname(filePath)] || "application/octet-stream", data);
  });
}

async function checkAlerts() {
  const db = readDb();
  const today = toDateOnly(new Date());
  const dueItems = db.inspections
    .filter(item => item.status !== "closed" && item.status !== "removed")
    .map(item => ({ ...item, daysRemaining: daysUntil(item.expiryDate), state: inspectionState(item) }))
    .filter(item => item.state === "expired" || item.state === "expiring");

  for (const item of dueItems) {
    const alreadySent = db.alertLog.some(log => log.inspectionId === item.id && log.date === today);
    if (alreadySent) continue;
    const result = await sendInspectionEmail(item, db).catch(error => ({ ok: false, error: error.message }));
    db.alertLog.push({
      id: crypto.randomUUID(),
      inspectionId: item.id,
      date: today,
      at: new Date().toISOString(),
      ok: result.ok,
      detail: result.ok ? "Email sent" : result.error
    });
    audit(db, null, result.ok ? "alert.sent" : "alert.failed", `${itemLabel(item)}: ${result.ok ? "sent" : result.error}`);
  }
  db.alertLog = db.alertLog.slice(-2000);
  writeDb(db);
}

function alertRecipientsForItem(item, db) {
  const department = String(item.responsibleDepartment || "").trim().toLowerCase();
  if (!department) return [];
  return db.users
    .filter(user => user.active !== false && String(user.department || "").trim().toLowerCase() === department)
    .map(user => user.email)
    .filter(Boolean);
}

async function sendInspectionEmail(item, db) {
  const recipients = alertRecipientsForItem(item, db);
  if (!recipients.length) return { ok: false, error: `No active alert recipients for ${item.responsibleDepartment || "unspecified department"}` };
  const subject = `[Inspection ${item.state.toUpperCase()}] ${item.serialNumber} - ${item.itemName}`;
  const body = [
    `Inspection alert for ${item.itemName}`,
    "",
    `Serial number: ${item.serialNumber}`,
    `Tag number: ${item.tagNumber || "N/A"}`,
    `Type: ${item.equipmentType || "N/A"}`,
    `Location: ${item.location}`,
    `Rig: ${item.rig || "N/A"}`,
    `Responsible department: ${item.responsibleDepartment || "N/A"}`,
    `Certificate: ${item.certificateNo || "N/A"}`,
    `Inspection date: ${item.inspectionDate}`,
    `Expiry date: ${item.expiryDate}`,
    `Days remaining: ${item.daysRemaining}`,
    `Status: ${item.state}`,
    "",
    "Alerts will continue daily until this item is removed or renewed in the tracker."
  ].join("\r\n");

  if (!process.env.SMTP_HOST) {
    console.log(`Email alert not sent; SMTP_HOST is missing. Subject: ${subject}`);
    return { ok: false, error: "SMTP_HOST is not configured" };
  }

  await sendSmtpMail({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 465),
    secure: process.env.SMTP_SECURE !== "false",
    user: process.env.SMTP_USER || "",
    pass: process.env.SMTP_PASS || "",
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to: recipients,
    subject,
    body
  });
  return { ok: true };
}

function sendSmtpMail(config) {
  return new Promise((resolve, reject) => {
    const socket = config.secure
      ? tls.connect(config.port, config.host, { servername: config.host })
      : net.connect(config.port, config.host);
    let buffer = "";
    let step = 0;
    const commands = [];
    const encodedUser = Buffer.from(config.user).toString("base64");
    const encodedPass = Buffer.from(config.pass).toString("base64");
    const from = config.from || config.user;
    const message = [
      `From: ${from}`,
      `To: ${config.to.join(", ")}`,
      `Subject: ${config.subject}`,
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=utf-8",
      "",
      config.body
    ].join("\r\n");

    commands.push(`EHLO ${config.host}`);
    if (config.user && config.pass) commands.push("AUTH LOGIN", encodedUser, encodedPass);
    commands.push(`MAIL FROM:<${from}>`);
    config.to.forEach(email => commands.push(`RCPT TO:<${email}>`));
    commands.push("DATA", `${message}\r\n.`, "QUIT");

    socket.setTimeout(20000);
    socket.on("timeout", () => reject(new Error("SMTP connection timed out")));
    socket.on("error", reject);
    socket.on("data", chunk => {
      buffer += chunk.toString();
      const lines = buffer.split(/\r?\n/);
      const last = lines[lines.length - 2] || "";
      if (!/^\d{3}[ -]/.test(last)) return;
      const code = Number(last.slice(0, 3));
      if (code >= 400) return reject(new Error(`SMTP error: ${last}`));
      if (step < commands.length) {
        socket.write(`${commands[step++]}\r\n`);
        buffer = "";
      } else {
        resolve();
        socket.end();
      }
    });
  });
}

function startServer() {
  ensureDatabase();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname.startsWith("/api/")) return handleApi(req, res, url.pathname);
    serveStatic(req, res, url.pathname);
  });
  server.listen(PORT, HOST, () => {
    console.log(`Rig Inspection Tracker running at http://${HOST}:${PORT}`);
    console.log(`Default login: ${DEFAULT_ADMIN_EMAIL} / ${DEFAULT_ADMIN_PASSWORD}`);
    checkAlerts();
    setInterval(checkAlerts, ALERT_CHECK_INTERVAL_MINUTES * 60 * 1000);
  });
}

startServer();
