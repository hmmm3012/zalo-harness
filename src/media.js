// Ảnh trong chat: lưu link ảnh theo message_id, đưa ảnh cho model, xem lại ảnh cũ
import { chatCompletion } from "./deepseek.js";

// Model không đọc được ảnh thì lượt có ảnh sẽ dùng settings.vision_model
const NON_VISION_MODELS = ["deepseek-v4-pro"];
export const supportsVision = (model) => !NON_VISION_MODELS.includes(model);

export function initMediaTables(sql) {
  sql.exec("CREATE TABLE IF NOT EXISTS media(message_id TEXT PRIMARY KEY, url TEXT NOT NULL, caption TEXT, user_name TEXT, at INTEGER NOT NULL)");
}

export function photoUrlOf(m) {
  if (m.photo_url) return String(m.photo_url);
  if (typeof m.photo === "string" && /^https?:\/\//.test(m.photo)) return m.photo;
  return null;
}

export function recordImage(sql, { messageId, url, caption, userName, at }) {
  sql.exec(
    "INSERT OR REPLACE INTO media(message_id, url, caption, user_name, at) VALUES(?, ?, ?, ?, ?)",
    String(messageId),
    url,
    caption || null,
    userName || null,
    at || Date.now()
  );
  sql.exec("DELETE FROM media WHERE at < ?", Date.now() - 90 * 86400e3);
}

export function findImage(sql, id) {
  const key = String(id || "").trim();
  if (key === "latest" || key === "") return sql.exec("SELECT * FROM media ORDER BY at DESC LIMIT 1").toArray()[0] || null;
  return sql.exec("SELECT * FROM media WHERE message_id = ?", key).toArray()[0] || null;
}

export function imagePart(url) {
  return { type: "image_url", image_url: { url } };
}

// Tải ảnh rồi đổi sang data URL, dùng khi DeepSeek không tự tải được link
export async function toDataUrl(url, maxBytes = 8 * 1024 * 1024) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Tải ảnh lỗi HTTP ${res.status}`);
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.length > maxBytes) throw new Error("Ảnh quá lớn");
  const type = (res.headers.get("content-type") || "image/jpeg").split(";")[0];
  let bin = "";
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return `data:${type};base64,${btoa(bin)}`;
}

// Gọi model; nếu lỗi và trong messages có ảnh dạng link thì đổi ảnh sang base64 rồi thử lại một lần
export async function completeWithImages(env, opts) {
  try {
    return await chatCompletion(env, opts);
  } catch (e) {
    const parts = [];
    for (const msg of opts.messages) {
      if (Array.isArray(msg.content)) for (const p of msg.content) if (p.type === "image_url" && /^https?:/.test(p.image_url?.url)) parts.push(p);
    }
    if (!parts.length) throw e;
    console.error("Gọi model kèm link ảnh lỗi, thử lại bằng base64:", e.message);
    for (const p of parts) p.image_url.url = await toDataUrl(p.image_url.url);
    return chatCompletion(env, opts);
  }
}

// Công cụ describe_image: xem lại một ảnh đã gửi trước đó
export async function describeImage(env, sql, settings, { image_id, question }) {
  if (!settings.vision_enabled) return { error: "Tính năng đọc ảnh đang tắt" };
  const img = findImage(sql, image_id);
  if (!img) return { error: "Không tìm thấy ảnh với id này (có thể đã quá 90 ngày)" };
  const q = String(question || "").trim() || "Mô tả ngắn gọn nội dung ảnh. Nếu có chữ (thông báo lỗi, hoá đơn, tin nhắn) thì chép lại phần chữ quan trọng.";
  const res = await completeWithImages(env, {
    model: settings.vision_model,
    thinking: false,
    temperature: 0.2,
    maxTokens: 800,
    messages: [{ role: "user", content: [{ type: "text", text: `Trả lời bằng tiếng Việt. ${q}` }, imagePart(img.url)] }],
  });
  return {
    image_id: img.message_id,
    sent_by: img.user_name || undefined,
    caption: img.caption || undefined,
    answer: String(res.choices?.[0]?.message?.content || "").trim(),
  };
}
