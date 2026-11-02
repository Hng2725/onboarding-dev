# Ticket: Sandbox PrivOS lỗi `Worker exited with code 1` do phiên agent dùng chung vượt giới hạn token

- **Ngày phát hiện:** 31/10/2026
- **Môi trường:** roxane-dev.privos.io, room `6ae2bf696c26545f123b1d6d`, project `room-6ae2bf696c26545f123b1d6d-6ae2bf696c26545f123b1d6f`
- **Thành phần:** PrivOS Sandbox (`agents.sandbox.generate-async`, worker agent model `gauga`)
- **Mức độ:** Cao — sau khoảng 10 lần gọi, mọi yêu cầu AI của room đều thất bại

## Tóm tắt

Từ 05:07 ngày 30/10/2026, mọi yêu cầu Sandbox của room đều kết thúc với `terminalCause: worker_failed — Worker exited with code 1`. Dữ liệu `agents.sandbox.attempt-observation` cho thấy nguyên nhân thật:

```
RateLimitError: 429 rate_limit_error — Limit type: tokens. Current limit: 200000, Remaining: 200000
resume_from_unexpected_crash: gave up after 10 retries
```

`Remaining: 200000` nghĩa là hạn mức còn đầy nhưng yêu cầu vẫn bị từ chối, tức **một yêu cầu đơn lẻ đã lớn hơn 200.000 token**. Mọi lần gọi (30/10 và 31/10) đều chạy trong **cùng một `session_id`** (`a804e955-0a03-4f46-af14-bee32076b884`), nên lịch sử hội thoại của agent tích lũy qua từng lần gọi cho tới khi vượt giới hạn. Prompt app gửi chỉ khoảng 1–8 KB mỗi lần.

## Bằng chứng

| Lần gọi | Thời điểm | Kết quả |
|---|---|---|
| plan-1, module-2, 6–11 | 30/10 03:56–05:07 | Thành công (18–60 s) |
| module-12, 13, 14 | 30/10 05:07–05:10 | `worker_failed` sau khoảng 35 s |
| module-16 → 19 (thử lại 31/10) | 31/10 05:39–05:41 | `worker_failed`, cùng `session_id` |

Mỗi lần lỗi, worker thử lại 10 lần với lỗi 429 rồi thoát mã 1; không có token nào được sinh ra.

## Ảnh hưởng

- Onboarding app không tạo được bài học/câu hỏi bằng AI cho room này, phải dùng bản dự phòng (bài học dựng từ nguồn, câu hỏi mẫu "Thông tin sau có được nêu trong bài học không?").
- Admin bấm **AI viết lại** cũng không giúp được cho tới khi phiên được làm mới.

## Đề xuất xử lý (phía PrivOS)

- Không dùng chung một phiên hội thoại cho mọi lần `generate-async`; hoặc cho app truyền tham số mở phiên mới/không lưu lịch sử cho các yêu cầu sinh nội dung một lần.
- Tự cắt/tóm tắt lịch sử phiên trước khi vượt giới hạn token của nhà cung cấp model.
- Trả mã lỗi cụ thể (ví dụ `context_too_large` hoặc `rate_limited`) thay vì `worker_failed` chung, để app phân biệt lỗi tạm thời với lỗi cố định.

**Tạm thời:** Admin workspace repair/restart Sandbox của room (hoặc xóa phiên agent) để bắt đầu phiên mới, rồi bấm **AI viết lại** cho module cần làm lại.

## Phía app đã làm (31/10/2026)

- Máy chủ coi `worker_failed` là lỗi tạm thời và tự gửi lại 1 lần (sau 3 s) — giúp với lỗi 429 thoáng qua, không giúp được khi phiên đã quá lớn.
- Khi Sandbox vẫn lỗi, app viết lại bài học và câu hỏi bằng Native AI Chat (nếu có quyền) trước khi dùng bản dự phòng.
- Câu hỏi mẫu được gắn cảnh báo cho Admin; tab Câu hỏi có nút **AI viết lại** chỉ soạn lại câu hỏi, giữ nguyên bài học.
