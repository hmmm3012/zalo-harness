// Registry công cụ cho model. Thêm tool mới: thêm định nghĩa vào TOOL_DEFS và handler vào HANDLERS.
import { searchArticles, getArticle } from "./store.js";
import { sendText } from "./zalo.js";

export const TOOL_DEFS = [
  {
    type: "function",
    function: {
      name: "search_knowledge",
      description:
        "Tìm trong kho kiến thức (hướng dẫn sử dụng, câu hỏi thường gặp, thông tin hệ thống). Gọi trước khi trả lời câu hỏi về phần mềm. Dùng vài từ khoá ngắn; có thể gọi lại với từ khoá khác nếu chưa thấy.",
      parameters: {
        type: "object",
        properties: { query: { type: "string", description: "Từ khoá tìm kiếm, ví dụ: 'đổi mật khẩu', 'xuất báo cáo excel'" } },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_article",
      description: "Lấy toàn văn một bài viết trong kho kiến thức theo id, khi nội dung trong kết quả tìm kiếm bị cắt ngắn.",
      parameters: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
    },
  },
  {
    type: "function",
    function: {
      name: "notify_admin",
      description:
        "Chuyển yêu cầu cho nhân viên hỗ trợ: khi không tìm được câu trả lời, khi người dùng gặp lỗi cần người kiểm tra tài khoản/dữ liệu, hoặc khi người dùng muốn gặp nhân viên.",
      parameters: {
        type: "object",
        properties: {
          reason: { type: "string", description: "Lý do chuyển" },
          summary: { type: "string", description: "Tóm tắt vấn đề của người dùng, đủ để nhân viên xử lý" },
        },
        required: ["reason", "summary"],
      },
    },
  },
];

export const GROUP_TOOL_DEFS = [
  {
    type: "function",
    function: {
      name: "read_group_messages",
      description:
        "Đọc lại tin nhắn đã lưu của nhóm này theo khoảng thời gian (giờ Việt Nam) và/hoặc từ khoá. Dùng khi cần xem tin cũ hơn phần 'Tin nhắn gần đây' hoặc tìm ai đã nói gì về một chuyện.",
      parameters: {
        type: "object",
        properties: {
          from: { type: "string", description: "Từ lúc, dạng 'YYYY-MM-DD' hoặc 'YYYY-MM-DD HH:mm'" },
          to: { type: "string", description: "Đến lúc, cùng định dạng. Bỏ trống = đến hiện tại" },
          hours_back: { type: "number", description: "Thay cho from: đọc N giờ gần nhất" },
          keyword: { type: "string", description: "Chỉ lấy tin có chứa từ này (trong nội dung hoặc tên người gửi)" },
          limit: { type: "integer", description: "Số tin tối đa, mặc định 300" },
        },
      },
    },
  },
];

export const IMAGE_TOOL_DEF = {
  type: "function",
  function: {
    name: "describe_image",
    description:
      "Xem lại một ảnh đã được gửi trước đó trong cuộc trò chuyện này, theo id ảnh (dạng [ảnh id:...] trong tin nhắn) hoặc 'latest' cho ảnh gần nhất. Có thể hỏi một câu cụ thể về ảnh.",
    parameters: {
      type: "object",
      properties: {
        image_id: { type: "string", description: "id ảnh, hoặc 'latest'" },
        question: { type: "string", description: "Câu hỏi về ảnh, bỏ trống để lấy mô tả chung" },
      },
      required: ["image_id"],
    },
  },
};

export const toolsFor = (isGroup, vision = true) => [...(isGroup ? GROUP_TOOL_DEFS : TOOL_DEFS), ...(vision ? [IMAGE_TOOL_DEF] : [])];

const EXCERPT = 1800;

const HANDLERS = {
  async describe_image(args, ctx) {
    if (!ctx.describeImage) return { error: "Không dùng được ở đây" };
    return ctx.describeImage(args || {});
  },

  async read_group_messages(args, ctx) {
    if (!ctx.readGroup) return { error: "Chỉ dùng được trong nhóm" };
    return ctx.readGroup(args || {});
  },

  async search_knowledge({ query }, ctx) {
    const rows = await searchArticles(ctx.env.DB, query || "", 4);
    if (!rows.length) return { found: 0, note: "Không có bài viết phù hợp. Thử từ khoá khác hoặc báo chưa có thông tin." };
    return {
      found: rows.length,
      results: rows.map((r, i) => ({
        id: r.id,
        title: r.title,
        content: i < 3 ? (r.content.length > EXCERPT ? r.content.slice(0, EXCERPT) + " …[cắt, dùng get_article để đọc đủ]" : r.content) : undefined,
      })),
    };
  },

  async get_article({ id }, ctx) {
    const a = await getArticle(ctx.env.DB, Number(id));
    return a ? { id: a.id, title: a.title, content: a.content } : { error: "Không tìm thấy bài viết" };
  },

  async notify_admin({ reason, summary }, ctx) {
    const targets = ctx.settings.notify_chat_ids || [];
    if (ctx.dryRun) return { sent: false, note: "Chế độ thử: không gửi thật. Hãy báo người dùng là đã chuyển cho nhân viên." };
    if (!targets.length) return { sent: false, note: "Chưa cấu hình người nhận. Xin lỗi người dùng và đề nghị họ liên hệ kênh hỗ trợ khác." };
    const msg = `🔔 Cần hỗ trợ\nChat: ${ctx.chatId} (${ctx.userName || "?"})\nLý do: ${reason}\nTóm tắt: ${summary}`;
    let ok = 0;
    for (const t of targets) {
      try {
        await sendText(ctx.env.ZALO_BOT_TOKEN, t, msg);
        ok++;
      } catch (e) {
        console.error("notify_admin", t, e.message);
      }
    }
    return { sent: ok > 0, note: ok ? "Đã chuyển cho nhân viên hỗ trợ." : "Gửi thất bại, xin lỗi người dùng." };
  },
};

export async function runTool(toolCall, ctx) {
  const name = toolCall.function?.name;
  let args = {};
  try {
    args = JSON.parse(toolCall.function?.arguments || "{}");
  } catch {
    return JSON.stringify({ error: "Tham số không phải JSON hợp lệ" });
  }
  const fn = HANDLERS[name];
  if (!fn) return JSON.stringify({ error: `Không có công cụ ${name}` });
  try {
    return JSON.stringify(await fn(args, ctx));
  } catch (e) {
    return JSON.stringify({ error: String(e.message || e) });
  }
}
