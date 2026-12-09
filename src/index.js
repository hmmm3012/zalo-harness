// Worker chính: nhận webhook Zalo, API quản trị, trang admin
import adminHtml from "./admin.html";
import { zaloCall, sendText, setZaloBase } from "./zalo.js";
import * as store from "./store.js";

export { ChatSession } from "./session.js";

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8" } });

function safeEqual(a, b) {
  const ea = new TextEncoder().encode(String(a || ""));
  const eb = new TextEncoder().encode(String(b || ""));
  if (ea.length !== eb.length || ea.length === 0) return false;
  return crypto.subtle.timingSafeEqual(ea, eb);
}

const session = (env, chatId) => env.CHAT.get(env.CHAT.idFromName(String(chatId)));

export default {
  async fetch(request, env, ctx) {
    setZaloBase(env.ZALO_API_BASE);
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    try {
      if (path === "/webhook" && request.method === "POST") return await handleWebhook(request, env, ctx);
      if (path === "/admin") return new Response(adminHtml, { headers: { "content-type": "text/html; charset=utf-8" } });
      if (path.startsWith("/admin/api/")) return await handleAdmin(request, env, url, path.slice("/admin/api".length));
      if (path === "/" || path === "/health") return json({ ok: true, service: "zalo-harness" });
      return json({ error: "not found" }, 404);
    } catch (e) {
      console.error(e?.stack || e);
      return json({ error: String(e?.message || e) }, 500);
    }
  },
};

async function handleWebhook(request, env, ctx) {
  if (!env.ZALO_WEBHOOK_SECRET || !safeEqual(request.headers.get("x-bot-api-secret-token"), env.ZALO_WEBHOOK_SECRET)) {
    return json({ error: "forbidden" }, 403);
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: true, ignored: "invalid json" });
  }
  const update = body?.result ?? body;
  const m = update?.message;
  ctx.waitUntil(
    store
      .logEvent(env.DB, { chat_id: m?.chat?.id, chat_type: m?.chat?.chat_type, event_name: update?.event_name, raw: JSON.stringify(body) })
      .catch((e) => console.error("logEvent", e.message))
  );
  if (!m?.chat?.id || m.from?.is_bot) return json({ ok: true, ignored: true });
  const r = await session(env, m.chat.id).enqueue({ event_name: update.event_name, message: m });
  return json({ ok: true, ...r });
}

async function handleAdmin(request, env, url, p) {
  if (!env.ADMIN_TOKEN) return json({ error: "Chưa cấu hình secret ADMIN_TOKEN" }, 503);
  const auth = request.headers.get("authorization") || "";
  if (!safeEqual(auth.replace(/^Bearer\s+/i, ""), env.ADMIN_TOKEN)) return json({ error: "Sai admin token" }, 401);

  const db = env.DB;
  const method = request.method;
  const body = method === "GET" || method === "DELETE" ? {} : await request.json().catch(() => ({}));
  let m;

  if (p === "/overview" && method === "GET") {
    const [settings, prompt, today, chats, articles] = await Promise.all([
      store.getSettings(db),
      store.activePrompt(db),
      store.tokensToday(db),
      db.prepare("SELECT COUNT(*) AS n FROM chats").first(),
      db.prepare("SELECT COUNT(*) AS n FROM articles").first(),
    ]);
    let webhook = null;
    let bot = null;
    if (env.ZALO_BOT_TOKEN) {
      webhook = await zaloCall(env.ZALO_BOT_TOKEN, "getWebhookInfo").catch((e) => ({ error: e.message }));
      bot = await zaloCall(env.ZALO_BOT_TOKEN, "getMe").catch((e) => ({ error: e.message }));
    }
    return json({
      secrets: {
        ZALO_BOT_TOKEN: !!env.ZALO_BOT_TOKEN,
        ZALO_WEBHOOK_SECRET: !!env.ZALO_WEBHOOK_SECRET,
        DEEPSEEK_API_KEY: !!env.DEEPSEEK_API_KEY,
        ADMIN_TOKEN: true,
      },
      expected_webhook_url: `${url.origin}/webhook`,
      webhook,
      bot,
      settings,
      active_prompt_id: prompt.id,
      today,
      counts: { chats: chats?.n || 0, articles: articles?.n || 0 },
    });
  }

  if (p === "/settings") {
    if (method === "GET") return json(await store.getSettings(db));
    if (method === "PUT") return json(await store.saveSettings(db, body));
  }

  if (p === "/prompts") {
    if (method === "GET") {
      const active = await store.activePrompt(db);
      return json({ active, versions: await store.listPrompts(db) });
    }
    if (method === "POST") return json({ id: await store.addPrompt(db, body.content, body.note, body.activate !== false) });
  }
  if ((m = p.match(/^\/prompts\/(\d+)$/)) && method === "GET") return json(await store.getPrompt(db, Number(m[1])));
  if ((m = p.match(/^\/prompts\/(\d+)\/activate$/)) && method === "POST") {
    await store.activatePrompt(db, Number(m[1]));
    return json({ ok: true });
  }

  if (p === "/articles") {
    if (method === "GET") return json(await store.listArticles(db));
    if (method === "POST") return json({ id: await store.saveArticle(db, body) });
  }
  if (p === "/articles/search" && method === "GET") return json(await store.searchArticles(db, url.searchParams.get("q") || "", 10));
  if ((m = p.match(/^\/articles\/(\d+)$/))) {
    const id = Number(m[1]);
    if (method === "GET") return json(await store.getArticle(db, id));
    if (method === "PUT") return json({ id: await store.saveArticle(db, body, id) });
    if (method === "DELETE") {
      await store.deleteArticle(db, id);
      return json({ ok: true });
    }
  }

  if (p === "/chats" && method === "GET") return json(await store.listChats(db));
  if ((m = p.match(/^\/chats\/([^/]+)$/)) && method === "GET") {
    const id = decodeURIComponent(m[1]);
    const [history, override] = await Promise.all([session(env, id).getHistory(), store.chatOverride(db, id)]);
    return json({ ...history, prompt_override: override });
  }
  if ((m = p.match(/^\/chats\/([^/]+)\/reset$/)) && method === "POST") return json(await session(env, decodeURIComponent(m[1])).reset(!!body.group_log));
  if ((m = p.match(/^\/chats\/([^/]+)\/prompt$/)) && method === "PUT") {
    await store.setChatOverride(db, decodeURIComponent(m[1]), body.prompt_override || "");
    return json({ ok: true });
  }
  if ((m = p.match(/^\/chats\/([^/]+)\/send$/)) && method === "POST") {
    // Admin nhắn trực tiếp cho người dùng (không qua model)
    await sendText(env.ZALO_BOT_TOKEN, decodeURIComponent(m[1]), String(body.text || ""));
    return json({ ok: true });
  }

  if (p === "/logs" && method === "GET") {
    return json(await store.listLogs(db, { chatId: url.searchParams.get("chat_id") || undefined, limit: Number(url.searchParams.get("limit") || 100) }));
  }

  if (p === "/playground" && method === "POST") {
    const id = `playground:${body.group ? "group" : body.session || "default"}`;
    if (body.reset) return json(await session(env, id).reset(true));
    const opts = { group: !!body.group, silent: !!body.silent, imageUrl: body.image_url ? String(body.image_url) : undefined };
    return json(await session(env, id).playground(id, String(body.text || ""), String(body.as_name || "Admin (thử)"), opts));
  }

  if (p === "/events" && method === "GET") return json(await store.listEvents(db, Number(url.searchParams.get("limit") || 100)));

  if (p === "/webhook/set" && method === "POST") {
    if (!env.ZALO_WEBHOOK_SECRET) return json({ error: "Chưa có secret ZALO_WEBHOOK_SECRET" }, 400);
    const result = await zaloCall(env.ZALO_BOT_TOKEN, "setWebhook", { url: `${url.origin}/webhook`, secret_token: env.ZALO_WEBHOOK_SECRET });
    return json(result);
  }
  if (p === "/webhook/delete" && method === "POST") return json(await zaloCall(env.ZALO_BOT_TOKEN, "deleteWebhook"));

  return json({ error: "not found" }, 404);
}
