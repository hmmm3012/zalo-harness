// Truy cập D1: cài đặt, system prompt, kho kiến thức, chat, log
export const DEFAULT_SETTINGS = {
  bot_enabled: true,
  model: "deepseek-flash",
  thinking: false,
  temperature: 0.3,
  max_output_tokens: 1500,
  history_messages: 20,
  max_tool_rounds: 4,
  rate_limit_per_min: 8,
  daily_token_budget: 3000000,
  parse_mode: "",
  fallback_message: "Xin lỗi, hệ thống đang bận. Bạn vui lòng thử lại sau ít phút nhé.",
  unsupported_message: "Hiện mình chỉ đọc được tin nhắn dạng chữ. Bạn mô tả bằng chữ giúp mình nhé.",
  rate_limit_message: "Bạn gửi hơi nhanh, đợi mình một chút rồi gửi tiếp nhé.",
  admin_user_ids: [],
  notify_chat_ids: [],
  group_mode: "mention",
  group_triggers: [],
  group_context_messages: 80,
  group_retention_days: 60,
  log_webhook_events: true,
  vision_enabled: true,
  vision_model: "deepseek-flash",
};

export const DEFAULT_PROMPT = `Bạn là trợ lý hỗ trợ người dùng qua Zalo cho phần mềm [TÊN PHẦN MỀM]. Nhiệm vụ của bạn là hướng dẫn sử dụng phần mềm và giải đáp thắc mắc liên quan đến hệ thống.

Nguyên tắc:
- Trả lời bằng tiếng Việt, ngắn gọn, thân thiện. Xưng "mình", gọi người dùng là "bạn".
- Với mọi câu hỏi về phần mềm hoặc hệ thống, luôn gọi công cụ search_knowledge để tra kho kiến thức trước khi trả lời. Có thể tìm nhiều lần với từ khoá khác nhau.
- Chỉ trả lời dựa trên thông tin tìm được và phần kiến thức cố định bên dưới. Không tự bịa tính năng, đường dẫn hay số liệu.
- Nếu không tìm thấy thông tin, nói rõ là mình chưa có thông tin đó, hỏi thêm chi tiết, hoặc dùng công cụ notify_admin để chuyển cho nhân viên hỗ trợ.
- Khi hướng dẫn thao tác, viết thành các bước đánh số, mỗi bước một dòng.
- Zalo không hiển thị markdown: không dùng **, #, bảng hay khối code.
- Người dùng có thể gửi ảnh, thường là ảnh chụp màn hình. Đọc kỹ nội dung ảnh (thông báo lỗi, màn hình đang mở) để hướng dẫn đúng. Muốn xem lại ảnh đã gửi trước đó thì dùng công cụ describe_image với id ảnh.
- Không bao giờ hỏi hoặc ghi nhận mật khẩu, mã OTP hay thông tin thanh toán của người dùng.
- Câu hỏi ngoài phạm vi phần mềm: lịch sự cho biết bạn chỉ hỗ trợ về phần mềm.`;

const now = () => Date.now();

export async function getSettings(db) {
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'config'").first();
  let saved = {};
  try {
    saved = row ? JSON.parse(row.value) : {};
  } catch {}
  return { ...DEFAULT_SETTINGS, ...saved };
}

export async function saveSettings(db, patch) {
  const current = await getSettings(db);
  const next = { ...current };
  for (const [k, v] of Object.entries(patch || {})) {
    if (!(k in DEFAULT_SETTINGS)) continue;
    const def = DEFAULT_SETTINGS[k];
    if (Array.isArray(def)) {
      next[k] = (Array.isArray(v) ? v : String(v).split(/[\s,]+/)).map(String).filter(Boolean);
    } else if (typeof def === "number") {
      const n = Number(v);
      if (Number.isFinite(n)) next[k] = n;
    } else if (typeof def === "boolean") {
      next[k] = v === true || v === "true" || v === 1 || v === "1";
    } else {
      next[k] = String(v ?? "");
    }
  }
  await db
    .prepare("INSERT INTO settings(key, value, updated_at) VALUES('config', ?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?1, updated_at = ?2")
    .bind(JSON.stringify(next), now())
    .run();
  return next;
}

// ---------- System prompt ----------
export async function activePrompt(db) {
  const row = await db.prepare("SELECT id, content FROM prompts WHERE active = 1 ORDER BY id DESC LIMIT 1").first();
  return row || { id: 0, content: DEFAULT_PROMPT };
}

export async function listPrompts(db, limit = 30) {
  const { results } = await db
    .prepare("SELECT id, note, active, created_at, substr(content, 1, 160) AS preview, length(content) AS length FROM prompts ORDER BY id DESC LIMIT ?1")
    .bind(limit)
    .all();
  return results;
}

export async function getPrompt(db, id) {
  return db.prepare("SELECT * FROM prompts WHERE id = ?1").bind(id).first();
}

export async function addPrompt(db, content, note, activate = true) {
  if (!content || !String(content).trim()) throw new Error("Nội dung prompt trống");
  const res = await db
    .prepare("INSERT INTO prompts(content, note, active, created_at) VALUES(?1, ?2, 0, ?3)")
    .bind(String(content), note || null, now())
    .run();
  const id = res.meta.last_row_id;
  if (activate) await activatePrompt(db, id);
  return id;
}

export async function activatePrompt(db, id) {
  const exists = await db.prepare("SELECT id FROM prompts WHERE id = ?1").bind(id).first();
  if (!exists) throw new Error("Không tìm thấy phiên bản prompt");
  await db.batch([
    db.prepare("UPDATE prompts SET active = 0 WHERE active = 1"),
    db.prepare("UPDATE prompts SET active = 1 WHERE id = ?1").bind(id),
  ]);
}

// ---------- Kho kiến thức ----------
export function ftsQuery(q) {
  const words = (String(q).toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).filter((w) => w.length > 1).slice(0, 12);
  return words.map((w) => `"${w}"`).join(" OR ");
}

export async function searchArticles(db, query, limit = 4) {
  const fq = ftsQuery(query);
  if (!fq) return [];
  const { results } = await db
    .prepare(
      `SELECT a.id, a.title, a.content, a.tags, bm25(articles_fts, 5.0, 1.0, 3.0) AS score
       FROM articles_fts JOIN articles a ON a.id = articles_fts.rowid
       WHERE articles_fts MATCH ?1 ORDER BY score LIMIT ?2`
    )
    .bind(fq, limit)
    .all();
  return results;
}

export async function listArticles(db) {
  const { results } = await db
    .prepare("SELECT id, title, tags, pinned, updated_at, length(content) AS length FROM articles ORDER BY pinned DESC, updated_at DESC")
    .all();
  return results;
}

export async function getArticle(db, id) {
  return db.prepare("SELECT * FROM articles WHERE id = ?1").bind(id).first();
}

export async function pinnedArticles(db) {
  const { results } = await db.prepare("SELECT id, title, content FROM articles WHERE pinned = 1 ORDER BY id").all();
  return results;
}

export async function saveArticle(db, a, id = null) {
  const title = String(a.title || "").trim();
  const content = String(a.content || "").trim();
  const tags = String(a.tags || "").trim();
  const pinned = a.pinned ? 1 : 0;
  if (!title || !content) throw new Error("Cần có tiêu đề và nội dung");
  if (id) {
    await db.batch([
      db.prepare("UPDATE articles SET title=?1, content=?2, tags=?3, pinned=?4, updated_at=?5 WHERE id=?6").bind(title, content, tags, pinned, now(), id),
      db.prepare("DELETE FROM articles_fts WHERE rowid = ?1").bind(id),
      db.prepare("INSERT INTO articles_fts(rowid, title, content, tags) VALUES(?1, ?2, ?3, ?4)").bind(id, title, content, tags),
    ]);
    return id;
  }
  const res = await db
    .prepare("INSERT INTO articles(title, content, tags, pinned, updated_at) VALUES(?1, ?2, ?3, ?4, ?5)")
    .bind(title, content, tags, pinned, now())
    .run();
  const newId = res.meta.last_row_id;
  await db.prepare("INSERT INTO articles_fts(rowid, title, content, tags) VALUES(?1, ?2, ?3, ?4)").bind(newId, title, content, tags).run();
  return newId;
}

export async function deleteArticle(db, id) {
  await db.batch([
    db.prepare("DELETE FROM articles WHERE id = ?1").bind(id),
    db.prepare("DELETE FROM articles_fts WHERE rowid = ?1").bind(id),
  ]);
}

// ---------- Chats ----------
export async function upsertChat(db, chatId, chatType, sender) {
  const t = now();
  await db
    .prepare(
      `INSERT INTO chats(chat_id, chat_type, last_sender, message_count, first_at, last_at) VALUES(?1, ?2, ?3, 1, ?4, ?4)
       ON CONFLICT(chat_id) DO UPDATE SET chat_type = COALESCE(?2, chat_type), last_sender = COALESCE(?3, last_sender),
       message_count = message_count + 1, last_at = ?4`
    )
    .bind(chatId, chatType || null, sender || null, t)
    .run();
}

export async function listChats(db, limit = 100) {
  const { results } = await db.prepare("SELECT * FROM chats ORDER BY last_at DESC LIMIT ?1").bind(limit).all();
  return results;
}

export async function chatOverride(db, chatId) {
  const row = await db.prepare("SELECT prompt_override FROM chats WHERE chat_id = ?1").bind(chatId).first();
  return row?.prompt_override || "";
}

export async function setChatOverride(db, chatId, text) {
  const t = now();
  await db
    .prepare(
      `INSERT INTO chats(chat_id, prompt_override, message_count, first_at, last_at) VALUES(?1, ?2, 0, ?3, ?3)
       ON CONFLICT(chat_id) DO UPDATE SET prompt_override = ?2`
    )
    .bind(chatId, text ? String(text) : null, t)
    .run();
}

// ---------- Log ----------
export async function logTurn(db, r) {
  await db
    .prepare(
      `INSERT INTO turn_logs(chat_id, user_name, model, input_text, reply_text, prompt_tokens, cache_hit_tokens, completion_tokens, tool_calls, latency_ms, error, created_at)
       VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`
    )
    .bind(
      r.chatId,
      r.userName || null,
      r.model || null,
      (r.input || "").slice(0, 2000),
      (r.reply || "").slice(0, 4000),
      r.usage?.prompt || 0,
      r.usage?.hit || 0,
      r.usage?.completion || 0,
      r.toolCalls || 0,
      r.latency || 0,
      r.error || null,
      now()
    )
    .run();
}

export async function listLogs(db, { chatId, limit = 100 } = {}) {
  const stmt = chatId
    ? db.prepare("SELECT * FROM turn_logs WHERE chat_id = ?1 ORDER BY id DESC LIMIT ?2").bind(chatId, limit)
    : db.prepare("SELECT * FROM turn_logs ORDER BY id DESC LIMIT ?1").bind(limit);
  const { results } = await stmt.all();
  return results;
}

// ---------- Sự kiện webhook (để kiểm tra Zalo gửi gì về) ----------
export async function logEvent(db, e) {
  const s = await getSettings(db);
  if (!s.log_webhook_events) return;
  await db.batch([
    db
      .prepare("INSERT INTO webhook_events(chat_id, chat_type, event_name, raw, created_at) VALUES(?1, ?2, ?3, ?4, ?5)")
      .bind(e.chat_id || null, e.chat_type || null, e.event_name || null, String(e.raw || "").slice(0, 4000), now()),
    db.prepare("DELETE FROM webhook_events WHERE id <= (SELECT MAX(id) FROM webhook_events) - 300"),
  ]);
}

export async function listEvents(db, limit = 100) {
  const { results } = await db.prepare("SELECT * FROM webhook_events ORDER BY id DESC LIMIT ?1").bind(limit).all();
  return results;
}

export async function tokensToday(db) {
  const start = new Date();
  start.setUTCHours(0, 0, 0, 0);
  const row = await db
    .prepare("SELECT COALESCE(SUM(prompt_tokens + completion_tokens), 0) AS total, COUNT(*) AS turns FROM turn_logs WHERE created_at >= ?1")
    .bind(start.getTime())
    .first();
  return row || { total: 0, turns: 0 };
}
