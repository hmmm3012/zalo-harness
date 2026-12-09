// Durable Object: mỗi chat_id một phiên, giữ lịch sử và xử lý tin nhắn tuần tự
import { DurableObject } from "cloudflare:workers";
import { chatCompletion, addUsage } from "./deepseek.js";
import { sendText, sendTyping, setZaloBase } from "./zalo.js";
import { toolsFor, runTool } from "./tools.js";
import * as G from "./group.js";
import * as M from "./media.js";
import { getSettings, activePrompt, pinnedArticles, chatOverride, upsertChat, logTurn, tokensToday } from "./store.js";

const MODEL_ALIASES = { flash: "deepseek-flash", pro: "deepseek-v4-pro" };

export class ChatSession extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    setZaloBase(env.ZALO_API_BASE);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY AUTOINCREMENT, role TEXT NOT NULL, content TEXT NOT NULL, created_at INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS queue(message_id TEXT PRIMARY KEY, payload TEXT NOT NULL, received_at INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS seen(message_id TEXT PRIMARY KEY, at INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT)");
    G.initGroupTables(this.sql);
    M.initMediaTables(this.sql);
  }

  // ---------- meta helpers ----------
  getMeta(key) {
    return this.sql.exec("SELECT value FROM meta WHERE key = ?", key).toArray()[0]?.value ?? null;
  }
  setMeta(key, value) {
    if (value === null || value === undefined) this.sql.exec("DELETE FROM meta WHERE key = ?", key);
    else this.sql.exec("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, String(value));
  }

  // ---------- RPC từ Worker ----------
  async enqueue(update) {
    const m = update.message || {};
    const mid = String(m.message_id ?? `${m.date ?? Date.now()}-${crypto.randomUUID()}`);
    if (this.sql.exec("SELECT 1 FROM seen WHERE message_id = ?", mid).toArray().length) return { duplicate: true };
    this.sql.exec("INSERT INTO seen(message_id, at) VALUES(?, ?)", mid, Date.now());
    this.sql.exec("INSERT OR IGNORE INTO queue(message_id, payload, received_at) VALUES(?, ?, ?)", mid, JSON.stringify(update), Date.now());
    if ((await this.ctx.storage.getAlarm()) == null) await this.ctx.storage.setAlarm(Date.now());
    return { queued: true };
  }

  async getHistory() {
    return {
      summary: this.getMeta("summary"),
      model: this.getMeta("model"),
      last: JSON.parse(this.getMeta("last") || "null"),
      messages: this.sql.exec("SELECT id, role, content, created_at FROM messages ORDER BY id").toArray(),
      group_stats: G.groupLogStats(this.sql),
      group_log: G.recentGroupLog(this.sql, 300),
    };
  }

  // includeGroupLog: xoá cả nhật ký tin nhóm (chỉ dùng từ trang admin)
  async reset(includeGroupLog = false) {
    this.sql.exec("DELETE FROM messages");
    this.setMeta("summary", null);
    if (includeGroupLog) this.sql.exec("DELETE FROM group_log");
    return { ok: true };
  }

  // Dùng cho trang admin "Thử bot": chạy cùng pipeline nhưng không gửi qua Zalo
  // opts.group: giả lập nhóm; opts.silent: chỉ ghi tin vào nhóm, bot không trả lời
  async playground(chatId, text, userName = "Admin", opts = {}) {
    const settings = await getSettings(this.env.DB);
    await upsertChat(this.env.DB, chatId, opts.group ? "PLAYGROUND_GROUP" : "PLAYGROUND", userName);
    const imageId = opts.imageUrl ? `pg${Date.now()}` : undefined;
    if (imageId) M.recordImage(this.sql, { messageId: imageId, url: opts.imageUrl, caption: text, userName, at: Date.now() });
    if (opts.group) {
      G.logGroupMessage(this.sql, { userName, text: `${imageId ? `[ảnh id:${imageId}] ` : ""}${text}`, event: "playground", at: Date.now() });
      if (opts.silent) return { logged: true };
    }
    const r = await this.runTurn(
      { chatId, userName, chatType: opts.group ? "GROUP" : "PLAYGROUND", isGroup: !!opts.group, text, date: Date.now(), imageUrl: opts.imageUrl, imageId },
      settings,
      { dryRun: true }
    );
    if (opts.group) G.logGroupMessage(this.sql, { userName: "Bot", text: r.reply, event: "bot.reply", at: Date.now() });
    await this.maybeSummarize(settings);
    return r;
  }

  // ---------- Xử lý hàng đợi ----------
  async alarm() {
    this.sql.exec("DELETE FROM seen WHERE at < ?", Date.now() - 2 * 86400e3);
    for (let i = 0; i < 20; i++) {
      const row = this.sql.exec("SELECT message_id, payload FROM queue ORDER BY received_at LIMIT 1").toArray()[0];
      if (!row) return;
      this.sql.exec("DELETE FROM queue WHERE message_id = ?", row.message_id);
      try {
        await this.handleUpdate(JSON.parse(row.payload));
      } catch (e) {
        console.error("handleUpdate lỗi", e?.stack || e);
      }
    }
    if (this.sql.exec("SELECT 1 FROM queue LIMIT 1").toArray().length) await this.ctx.storage.setAlarm(Date.now() + 100);
  }

  async handleUpdate(update) {
    const env = this.env;
    const m = update.message || {};
    const ev = update.event_name || "";
    const chatId = String(m.chat?.id ?? "");
    if (!chatId) return;
    const user = m.from || {};
    const settings = await getSettings(env.DB);
    await upsertChat(env.DB, chatId, m.chat?.chat_type, user.display_name);
    if (!settings.bot_enabled) return;

    const reply = (t) => sendText(env.ZALO_BOT_TOKEN, chatId, t, settings.parse_mode);
    const text = String(m.text ?? m.caption ?? "").trim();
    const isAdmin = (settings.admin_user_ids || []).includes(String(user.id));
    const isGroup = G.isGroupChat(m.chat?.chat_type);
    const photoUrl = M.photoUrlOf(m);
    if (photoUrl && m.message_id != null) {
      M.recordImage(this.sql, { messageId: m.message_id, url: photoUrl, caption: text, userName: user.display_name, at: G.normTs(m.date) });
    }

    if (isGroup) {
      // Ghi mọi tin nhóm, rồi chỉ xử lý tiếp khi bot được gọi
      G.logGroupMessage(this.sql, {
        messageId: m.message_id,
        userId: user.id,
        userName: user.display_name,
        text: G.describeMessage(m, ev),
        event: ev,
        at: G.normTs(m.date),
      });
      G.pruneGroupLog(this.sql, settings.group_retention_days);
      if (settings.group_mode === "silent") return;
      if (settings.group_mode !== "all") {
        const bot = await G.botIdentity(this);
        if (!G.isTriggered(m, text, bot, settings.group_triggers)) return;
      }
    }

    if (text.startsWith("/")) {
      const handled = await this.command(text, { chatId, user, isAdmin, reply });
      if (handled) return;
    }

    if (!text && !(photoUrl && settings.vision_enabled)) {
      await reply(settings.unsupported_message);
      return;
    }

    if (!this.allowRate(settings.rate_limit_per_min)) {
      const warned = Number(this.getMeta("rl_warned") || 0);
      if (Date.now() - warned > 60000) {
        this.setMeta("rl_warned", Date.now());
        await reply(settings.rate_limit_message);
      }
      return;
    }

    await sendTyping(env.ZALO_BOT_TOKEN, chatId);
    const input = { chatId, userId: user.id, userName: user.display_name, chatType: m.chat?.chat_type, isGroup, text, date: m.date };
    if (photoUrl && settings.vision_enabled) {
      input.imageUrl = photoUrl;
      input.imageId = m.message_id;
    } else if (ev.includes("image")) input.note = "Người dùng có gửi kèm một hình ảnh (bot chưa xem được ảnh).";
    const r = await this.runTurn(input, settings);
    await reply(r.reply);
    if (isGroup) G.logGroupMessage(this.sql, { userName: "Bot", text: r.reply, event: "bot.reply", at: Date.now() });
    await this.maybeSummarize(settings);
  }

  allowRate(limit) {
    if (!limit || limit <= 0) return true;
    const t = Date.now();
    const arr = JSON.parse(this.getMeta("rl") || "[]").filter((x) => t - x < 60000);
    if (arr.length >= limit) return false;
    arr.push(t);
    this.setMeta("rl", JSON.stringify(arr));
    return true;
  }

  async command(text, { chatId, user, isAdmin, reply }) {
    const [cmd, ...args] = text.trim().split(/\s+/);
    switch (cmd.toLowerCase()) {
      case "/reset":
        await this.reset();
        await reply("Đã xoá lịch sử trò chuyện. Mình bắt đầu lại nhé!");
        return true;
      case "/id":
        await reply(`chat_id: ${chatId}\nuser_id: ${user.id}`);
        return true;
      case "/model": {
        if (!isAdmin) return false;
        const v = (args[0] || "").toLowerCase();
        if (!v || v === "default") {
          this.setMeta("model", null);
          await reply("Đã dùng model mặc định.");
        } else {
          this.setMeta("model", MODEL_ALIASES[v] || v);
          await reply(`Chat này sẽ dùng model: ${MODEL_ALIASES[v] || v}`);
        }
        return true;
      }
      case "/debug": {
        if (!isAdmin) return false;
        const last = JSON.parse(this.getMeta("last") || "null");
        const n = this.sql.exec("SELECT COUNT(*) AS n FROM messages").toArray()[0].n;
        await reply(
          last
            ? `Model: ${last.model}\nToken vào: ${last.usage.prompt} (cache hit ${last.usage.hit})\nToken ra: ${last.usage.completion}\nTool: ${last.toolCalls}\nThời gian: ${last.latency} ms\nTin trong lịch sử: ${n}${last.error ? "\nLỗi: " + last.error : ""}`
            : "Chưa có lượt nào."
        );
        return true;
      }
      default:
        return false;
    }
  }

  // ---------- Một lượt hội thoại ----------
  async runTurn(input, settings, { dryRun = false } = {}) {
    const env = this.env;
    const t0 = Date.now();
    const baseModel = this.getMeta("model") || settings.model;
    const model = input.imageUrl && !M.supportsVision(baseModel) ? settings.vision_model : baseModel;
    const usage = { prompt: 0, hit: 0, completion: 0 };
    let toolCalls = 0;
    let replyText = "";
    let error = null;

    try {
      if (settings.daily_token_budget > 0) {
        const today = await tokensToday(env.DB);
        if (today.total >= settings.daily_token_budget) throw new Error("Vượt ngân sách token trong ngày");
      }

      const [prompt, pinned, override] = await Promise.all([activePrompt(env.DB), pinnedArticles(env.DB), chatOverride(env.DB, input.chatId)]);
      const messages = [{ role: "system", content: buildSystem(prompt.content, pinned, override) }];
      const summary = this.getMeta("summary");
      if (summary) messages.push({ role: "system", content: `Tóm tắt phần hội thoại trước đó:\n${summary}` });
      const history = this.sql
        .exec("SELECT role, content FROM messages ORDER BY id DESC LIMIT ?", settings.history_messages)
        .toArray()
        .reverse();
      messages.push(...history.map((h) => ({ role: h.role, content: h.content })));
      if (input.isGroup) {
        // Đặt sau lịch sử hỏi đáp để phần đầu prompt vẫn trúng cache
        const st = G.groupLogStats(this.sql);
        const recent = G.recentGroupLog(this.sql, settings.group_context_messages);
        messages.push({
          role: "system",
          content:
            `# Tin nhắn gần đây trong nhóm (cũ → mới, giờ Việt Nam)\n` +
            `Bot bắt đầu lưu tin từ: ${st.first_at ? G.fmtTime(st.first_at) : "chưa có"} · đã lưu ${st.n} tin · đang hiện ${recent.length} tin gần nhất. ` +
            `Muốn đọc xa hơn hoặc tìm theo từ khoá, dùng công cụ read_group_messages.\n\n` +
            (G.formatLines(recent) || "(chưa có tin nào)"),
        });
      }
      const userContent = formatUser(input);
      messages.push({
        role: "user",
        content: input.imageUrl ? [{ type: "text", text: userContent }, M.imagePart(input.imageUrl)] : userContent,
      });

      const toolCtx = {
        env,
        settings,
        chatId: input.chatId,
        userName: input.userName,
        dryRun,
        readGroup: input.isGroup ? (args) => G.readGroupMessages(this.sql, args) : null,
        describeImage: (args) => M.describeImage(env, this.sql, settings, args),
      };
      for (let round = 0; round <= settings.max_tool_rounds; round++) {
        const useTools = round < settings.max_tool_rounds;
        const res = await M.completeWithImages(env, {
          model,
          messages,
          tools: useTools ? toolsFor(input.isGroup, settings.vision_enabled) : undefined,
          temperature: settings.temperature,
          thinking: settings.thinking,
          maxTokens: settings.max_output_tokens,
        });
        addUsage(usage, res.usage);
        const msg = res.choices?.[0]?.message || {};
        if (msg.tool_calls?.length) {
          const am = { role: "assistant", content: msg.content ?? "", tool_calls: msg.tool_calls };
          if (msg.reasoning_content) am.reasoning_content = msg.reasoning_content;
          messages.push(am);
          for (const tc of msg.tool_calls) {
            toolCalls++;
            messages.push({ role: "tool", tool_call_id: tc.id, content: await runTool(tc, toolCtx) });
          }
          continue;
        }
        replyText = String(msg.content || "").trim();
        break;
      }
      if (!replyText) throw new Error("Model không trả lời nội dung");

      const t = Date.now();
      this.sql.exec("INSERT INTO messages(role, content, created_at) VALUES('user', ?, ?)", userContent, t);
      this.sql.exec("INSERT INTO messages(role, content, created_at) VALUES('assistant', ?, ?)", replyText, t);
    } catch (e) {
      error = String(e?.message || e);
      console.error("runTurn", error);
      replyText = settings.fallback_message;
    }

    const result = { reply: replyText, model, usage, toolCalls, latency: Date.now() - t0, error };
    this.setMeta("last", JSON.stringify(result));
    try {
      await logTurn(env.DB, { ...result, chatId: input.chatId, userName: input.userName, input: input.text });
    } catch (e) {
      console.error("logTurn", e.message);
    }
    return result;
  }

  // Tóm tắt phần lịch sử cũ khi vượt ngưỡng để context không phình mãi
  async maybeSummarize(settings) {
    const keep = settings.history_messages;
    const n = this.sql.exec("SELECT COUNT(*) AS n FROM messages").toArray()[0].n;
    if (n <= keep + 10) return;
    const old = this.sql.exec("SELECT id, role, content FROM messages ORDER BY id LIMIT ?", n - keep).toArray();
    const prev = this.getMeta("summary");
    const transcript = old.map((m) => `${m.role === "user" ? "Người dùng" : "Bot"}: ${m.content}`).join("\n");
    try {
      const res = await chatCompletion(this.env, {
        model: "deepseek-flash",
        thinking: false,
        temperature: 0.2,
        maxTokens: 600,
        messages: [
          {
            role: "system",
            content:
              "Tóm tắt ngắn gọn (tối đa 200 từ, tiếng Việt) cuộc hội thoại hỗ trợ người dùng. Giữ lại: người dùng là ai, họ dùng tính năng nào, vấn đề gặp phải, những gì đã hướng dẫn và việc còn dang dở.",
          },
          { role: "user", content: `${prev ? `Tóm tắt trước đó:\n${prev}\n\n` : ""}Hội thoại mới cần gộp vào:\n${transcript}` },
        ],
      });
      const s = String(res.choices?.[0]?.message?.content || "").trim();
      if (!s) return;
      this.setMeta("summary", s);
      this.sql.exec("DELETE FROM messages WHERE id <= ?", old[old.length - 1].id);
    } catch (e) {
      console.error("summarize", e.message);
    }
  }
}

function buildSystem(prompt, pinned, override) {
  let s = prompt;
  if (pinned.length) {
    s += "\n\n# Kiến thức cố định\n" + pinned.map((a) => `## ${a.title}\n${a.content}`).join("\n\n");
  }
  if (override) s += `\n\n# Ghi chú riêng cho cuộc trò chuyện này\n${override}`;
  return s;
}

function formatUser(input) {
  let ts = Number(input.date) || Date.now();
  if (ts < 1e12) ts *= 1000; // phòng khi Zalo gửi giây thay vì mili giây
  const when = new Date(ts).toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" });
  const who = input.userName ? `${input.userName}` : "người dùng";
  const group = input.isGroup ? " · trong nhóm" : "";
  const img = input.imageId != null ? `\n[ảnh id:${input.imageId}]${input.text ? "" : " (gửi một ảnh, không kèm chữ)"}` : "";
  return `[${who}${group} · ${when}]${input.note ? `\n(${input.note})` : ""}${img}${input.text ? `\n${input.text}` : ""}`;
}
