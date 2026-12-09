// Zalo Bot Platform API helpers
let API_BASE = "https://bot-api.zaloplatforms.com";
export function setZaloBase(base) {
  if (base) API_BASE = base.replace(/\/+$/, "");
}
export const ZALO_MAX_TEXT = 2000;

export async function zaloCall(token, method, body = {}) {
  if (!token) throw new Error("Chưa cấu hình secret ZALO_BOT_TOKEN");
  const res = await fetch(`${API_BASE}/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  let data;
  try {
    data = await res.json();
  } catch {
    data = { ok: false, description: `HTTP ${res.status}` };
  }
  if (!data.ok) {
    throw new Error(`Zalo ${method} lỗi: ${data.description || res.status} (${data.error_code ?? "?"})`);
  }
  return data.result;
}

// Cắt văn bản dài thành các đoạn <= max ký tự, ưu tiên cắt ở ranh giới đoạn/dòng/từ
export function chunkText(text, max = ZALO_MAX_TEXT) {
  const out = [];
  let rest = String(text ?? "").trim();
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n\n", max);
    if (cut < max * 0.5) cut = rest.lastIndexOf("\n", max);
    if (cut < max * 0.5) cut = rest.lastIndexOf(" ", max);
    if (cut < max * 0.5) cut = max;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

export async function sendText(token, chatId, text, parseMode = "") {
  for (const part of chunkText(text)) {
    const body = { chat_id: chatId, text: part };
    if (parseMode) body.parse_mode = parseMode;
    try {
      await zaloCall(token, "sendMessage", body);
    } catch (e) {
      if (!parseMode) throw e;
      // Định dạng lỗi thì gửi lại dạng chữ thường
      await zaloCall(token, "sendMessage", { chat_id: chatId, text: part });
    }
  }
}

export function sendTyping(token, chatId) {
  return zaloCall(token, "sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});
}
