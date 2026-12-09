// Chế độ nhóm: ghi lại tin nhóm, nhận biết khi bot được gọi, đọc lại tin theo thời gian / từ khoá
import { zaloCall } from "./zalo.js";

const VN_OFFSET_MS = 7 * 3600e3;
const MAX_CHARS = 14000;

export function isGroupChat(chatType) {
  return !!chatType && String(chatType).toUpperCase() !== "PRIVATE" && String(chatType).toUpperCase() !== "PLAYGROUND";
}

export function initGroupTables(sql) {
  sql.exec(
    "CREATE TABLE IF NOT EXISTS group_log(id INTEGER PRIMARY KEY AUTOINCREMENT, message_id TEXT, user_id TEXT, user_name TEXT, text TEXT NOT NULL, event TEXT, at INTEGER NOT NULL)"
  );
  sql.exec("CREATE INDEX IF NOT EXISTS idx_group_log_at ON group_log(at)");
}

export function normTs(d) {
  let ts = Number(d) || Date.now();
  if (ts < 1e12) ts *= 1000;
  return ts;
}

export function fmtTime(ts) {
  return new Date(ts).toLocaleString("vi-VN", {
    timeZone: "Asia/Ho_Chi_Minh",
    hour: "2-digit",
    minute: "2-digit",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });
}

// Mô tả ngắn một tin nhắn để lưu vào nhật ký nhóm
export function describeMessage(m, ev = "") {
  const text = String(m.text ?? m.caption ?? "").trim();
  const img = ev.includes("image") ? `[ảnh id:${m.message_id}]` : "";
  if (text) return img ? `${img} ${text}` : text;
  if (img) return `${img} (gửi một ảnh)`;
  if (ev.includes("sticker")) return "[gửi sticker]";
  if (ev.includes("voice")) return "[gửi tin nhắn thoại]";
  return "[tin nhắn bot không đọc được]";
}

export function logGroupMessage(sql, { messageId, userId, userName, text, event, at }) {
  sql.exec(
    "INSERT INTO group_log(message_id, user_id, user_name, text, event, at) VALUES(?, ?, ?, ?, ?, ?)",
    messageId != null ? String(messageId) : null,
    userId != null ? String(userId) : null,
    userName || null,
    String(text),
    event || null,
    at || Date.now()
  );
}

export function pruneGroupLog(sql, days) {
  if (days > 0) sql.exec("DELETE FROM group_log WHERE at < ?", Date.now() - days * 86400e3);
}

export function formatLines(rows) {
  return rows.map((r) => `[${fmtTime(r.at)}] ${r.user_name || "?"}: ${r.text}`).join("\n");
}

export function recentGroupLog(sql, limit) {
  return sql.exec("SELECT * FROM group_log ORDER BY id DESC LIMIT ?", limit).toArray().reverse();
}

export function groupLogStats(sql) {
  return sql.exec("SELECT COUNT(*) AS n, MIN(at) AS first_at, MAX(at) AS last_at FROM group_log").toArray()[0];
}

// "YYYY-MM-DD" hoặc "YYYY-MM-DD HH:mm" theo giờ Việt Nam -> mili giây
export function parseVnTime(s, endOfDay = false) {
  if (!s) return null;
  const m = String(s).trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?/);
  if (!m) return null;
  const [, y, mo, d, h, mi] = m;
  const hasTime = h !== undefined;
  const utc = Date.UTC(+y, +mo - 1, +d, hasTime ? +h : endOfDay ? 23 : 0, hasTime ? +mi : endOfDay ? 59 : 0, !hasTime && endOfDay ? 59 : 0);
  return utc - VN_OFFSET_MS;
}

export function readGroupMessages(sql, { from, to, keyword, hours_back, limit } = {}) {
  const end = parseVnTime(to, true) ?? Date.now();
  let start = parseVnTime(from);
  if (start == null && hours_back) start = end - Number(hours_back) * 3600e3;
  if (start == null) start = end - 24 * 3600e3;
  const lim = Math.min(Math.max(Number(limit) || 300, 1), 1000);
  const kw = String(keyword || "").trim();
  const rows = (
    kw
      ? sql.exec(
          "SELECT * FROM group_log WHERE at BETWEEN ? AND ? AND (text LIKE ? OR user_name LIKE ?) ORDER BY id DESC LIMIT ?",
          start,
          end,
          `%${kw}%`,
          `%${kw}%`,
          lim
        )
      : sql.exec("SELECT * FROM group_log WHERE at BETWEEN ? AND ? ORDER BY id DESC LIMIT ?", start, end, lim)
  )
    .toArray()
    .reverse();
  const stats = groupLogStats(sql);
  let text = formatLines(rows);
  let truncated;
  if (text.length > MAX_CHARS) {
    text = text.slice(text.length - MAX_CHARS);
    text = text.slice(text.indexOf("\n") + 1);
    truncated = "Quá dài nên chỉ trả về phần mới nhất. Thu hẹp khoảng thời gian để đọc phần cũ hơn.";
  }
  return {
    range: `${fmtTime(start)} → ${fmtTime(end)}`,
    count: rows.length,
    truncated,
    logging_since: stats.first_at ? fmtTime(stats.first_at) : "chưa có tin nào",
    messages: text || "(không có tin nào trong khoảng này)",
  };
}

// Tên và id của bot (lấy từ getMe, lưu tạm 1 ngày trong meta của Durable Object)
export async function botIdentity(session) {
  const cached = JSON.parse(session.getMeta("bot_info") || "null");
  if (cached && Date.now() - cached.at < 86400e3) return cached;
  try {
    const me = await zaloCall(session.env.ZALO_BOT_TOKEN, "getMe");
    const info = { id: String(me.id ?? ""), name: String(me.account_name ?? ""), at: Date.now() };
    session.setMeta("bot_info", JSON.stringify(info));
    return info;
  } catch {
    return cached || { id: "", name: "" };
  }
}

const fold = (s) =>
  String(s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/đ/g, "d");

// Bot có đang được gọi trong tin nhắn nhóm này không
export function isTriggered(m, text, bot, triggers = []) {
  if (text.startsWith("/")) return true;
  if (bot.id) {
    const { date, message_id, text: _t, from, chat, ...rest } = m;
    if (new RegExp(`(^|[^0-9])${bot.id}([^0-9]|$)`).test(JSON.stringify(rest))) return true; // Zalo đánh dấu mention bằng id bot
  }
  const t = fold(text);
  if (bot.name && t.includes("@" + fold(bot.name))) return true;
  for (const w of triggers) {
    const f = fold(w).trim().replace(/^@/, "");
    if (f && (t.startsWith(f) || t.includes("@" + f))) return true;
  }
  return false;
}
