# zalo-harness

Bot Zalo hỏi đáp chạy trên Cloudflare Workers, dùng DeepSeek làm model điều phối.

- URL: https://zalo-harness.trinhminhhoang.workers.dev
- Trang quản trị: https://zalo-harness.trinhminhhoang.workers.dev/admin
- Webhook: https://zalo-harness.trinhminhhoang.workers.dev/webhook

## Kiến trúc

Zalo → `/webhook` (Worker, kiểm tra `X-Bot-Api-Secret-Token`) → Durable Object `ChatSession` theo `chat_id`
(SQLite riêng: lịch sử, hàng đợi, chống trùng) → alarm xử lý tuần tự → DeepSeek (vòng lặp tool) → `sendMessage` (cắt 2000 ký tự).

D1 `zalo-harness-db`: system prompt (có phiên bản), kho kiến thức + chỉ mục FTS5, cài đặt, danh sách chat, nhật ký token.

| File | Vai trò |
|---|---|
| `src/index.js` | Router: webhook, API admin, trang admin |
| `src/session.js` | Durable Object: harness, dựng context, vòng lặp agent, tóm tắt lịch sử, lệnh `/reset` `/id` `/model` `/debug` |
| `src/group.js` | Chế độ nhóm: lưu mọi tin nhóm, nhận biết khi bot được gọi, đọc lại tin theo thời gian / từ khoá |
| `src/media.js` | Ảnh: lưu `photo_url` theo `message_id`, đưa ảnh cho model, tự đổi sang base64 nếu DeepSeek không tải được link |
| `src/tools.js` | Registry tool: `search_knowledge`, `get_article`, `notify_admin` (chat 1-1), `read_group_messages` (nhóm), `describe_image` (cả hai) |
| `src/store.js` | Truy cập D1, prompt mặc định, cài đặt mặc định |
| `src/deepseek.js`, `src/zalo.js` | Client API |
| `src/admin.html` | Trang quản trị |
| `schema.sql` | Schema D1 |

## Chế độ nhóm

- Mọi tin nhóm nhận được đều được lưu vào bảng `group_log` của Durable Object (giữ `group_retention_days` ngày).
- `group_mode`: `mention` (mặc định, chỉ trả lời khi có @tên bot, lệnh `/` hoặc từ gọi trong `group_triggers`), `all`, `silent`.
- Khi trả lời, model thấy `group_context_messages` tin gần nhất và có thể gọi `read_group_messages` để đọc xa hơn.
- Prompt riêng cho từng nhóm đặt ở trang admin → Cuộc trò chuyện.
- Tab "Sự kiện webhook" lưu 300 payload gần nhất để kiểm tra Zalo gửi gì (tắt bằng `log_webhook_events`).

## Đọc ảnh

- Zalo gửi ảnh qua sự kiện `message.image.received`, link ảnh ở `message.photo_url`, chữ kèm theo ở `message.caption`.
- Lượt có ảnh: ảnh được đưa thẳng vào tin nhắn user (`image_url`). Model chính không đọc được ảnh (`deepseek-v4-pro`) thì lượt đó dùng `vision_model`.
- Ảnh được lưu link 90 ngày; model xem lại ảnh cũ bằng `describe_image` với id dạng `[ảnh id:...]`.
- Tắt bằng `vision_enabled`.

## Secrets (bắt buộc)

`ZALO_BOT_TOKEN`, `ZALO_WEBHOOK_SECRET` (8–256 ký tự), `DEEPSEEK_API_KEY`, `ADMIN_TOKEN`.
Đặt trong Dashboard → Workers → zalo-harness → Settings → Variables and Secrets, hoặc `npx wrangler secret put TEN`.

## Thêm tool mới

Thêm định nghĩa vào `TOOL_DEFS` và hàm xử lý cùng tên vào `HANDLERS` trong `src/tools.js`.

## Deploy lại

```
npm i -D wrangler
npx wrangler deploy
```

## Chạy thử cục bộ

Tạo `.dev.vars` với 4 secret ở trên (có thể thêm `DEEPSEEK_BASE_URL`, `ZALO_API_BASE` để trỏ tới server giả lập), rồi:

```
npx wrangler d1 execute zalo-harness-db --local --file schema.sql
npx wrangler dev
```
