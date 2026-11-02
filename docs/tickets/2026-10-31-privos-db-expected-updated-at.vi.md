# Ticket: PrivOS DB không thực thi `expectedUpdatedAt` — ghi chồng không bị chặn

- **Ngày phát hiện:** 31/10/2026
- **Môi trường:** roxane-dev.privos.io, app `6ad87c38fbc62e6c0f76918d`, room `6ae2bf696c26545f123b1d6d`
- **Thành phần:** PrivOS App Platform — tool `mcpapp.db.update`; Onboarding app — `src/onboarding/store.ts`, `src/onboarding/ai/jobs.ts`, `src/onboarding/ai/room-ai-lease.ts`, `src/onboarding/ai/review.ts`, `src/onboarding/templates.ts`
- **Mức độ:** Cao (mất dữ liệu âm thầm khi có hai tab/hai người cùng ghi)

## Tóm tắt

Onboarding app gửi `expectedUpdatedAt` trong mọi lệnh `mcpapp.db.update` để chặn ghi chồng (optimistic concurrency). Đã kiểm chứng trên host thật: **host bỏ qua tham số này** — cập nhật với mốc cũ, mốc sai và 5 cập nhật đồng thời đều thành công; bản ghi cuối cùng thắng. Host cũng bỏ qua im lặng mọi tham số lạ, nên app không có cách nào biết điều kiện đã bị bỏ qua.

Chỉ mục duy nhất (unique index) **có** được thực thi: tạo trùng khóa bị từ chối với lỗi `E11000 duplicate key`.

## Cách tái hiện (đã chạy 31/10/2026, bản ghi thử đã xóa)

Gọi `POST /api/v1/mcp-apps.tool-call` với quyền Admin room, collection `onboarding_ai_room_leases`, trên một bản ghi thử có `leaseKey` riêng (`probe-occ-…`), không đụng bản ghi thật `generation`:

| Bước | `expectedUpdatedAt` gửi lên | Kỳ vọng | Thực tế |
|---|---|---|---|
| 1. Cập nhật với mốc đúng | `2000-01-01T00:00:00.000Z` (= `updatedAt` hiện tại) | Thành công | Thành công |
| 2. Cập nhật lại với mốc cũ | `2000-01-01T00:00:00.000Z` (đã cũ) | Bị từ chối | **Thành công**, ghi đè |
| 3. Cập nhật với mốc rác | `1999-01-01T00:00:00.000Z` | Bị từ chối | **Thành công**, ghi đè |
| 4. 5 cập nhật đồng thời cùng mốc | `2000-01-01T00:00:03.000Z` | 1 thành công, 4 bị từ chối | **5/5 thành công** |
| 5. Tạo 2 bản ghi trùng `leaseKey` cùng lúc | — | 1 thành công | 1 thành công, 1 lỗi `E11000` ✅ |
| 6. Cập nhật kèm tham số lạ `thisArgDoesNotExist` | — | Bị từ chối | **Thành công**, tham số bị bỏ qua |

Kết quả thô: `occ-probe.json`, `occ-probe2.json` (scratchpad phiên làm việc 31/10/2026).

## Ảnh hưởng trong Onboarding app

1. **Khóa AI theo room không loại trừ lẫn nhau.** `acquireRoomAiLease` (`room-ai-lease.ts`) chỉ tạo bản ghi `generation` một lần; từ đó trở đi việc giành khóa là `update` kèm `expectedUpdatedAt`. Hai tab mở cùng room có thể cùng giành được khóa và cùng gửi yêu cầu AI. Hậu quả: gọi AI trùng (tốn token), room bị `PROJECT_BUSY`, kết quả của tab này ghi đè tab kia.
2. **Job AI bị ghi đè.** `updateJob` (`jobs.ts`) đọc–sửa–ghi cả bản ghi job. Khi hai tab cùng bơm một phiên tạo template, thay đổi của tab chậm hơn xóa mất thay đổi của tab nhanh hơn (ví dụ: một module vừa duyệt quay về trạng thái cũ, `cleanupState: confirmed` bị hạ về `pending` và chặn room).
3. **Bản nháp template và cờ cảnh báo.** `review.ts` và `templates.ts` dùng `expectedUpdatedAt` khi lưu cài đặt, xử lý cờ và checkpoint xuất bản. Hai Admin cùng sửa một bản nháp có thể mất chỉnh sửa của nhau mà không thấy lỗi.

Trường hợp thường gặp nhất: Admin mở cùng phiên "Tạo template bằng AI" ở hai tab trình duyệt (hoặc hai Admin cùng lúc).

## Đề xuất xử lý

**Phía PrivOS (ưu tiên):**
- Thực thi `expectedUpdatedAt` trong `mcpapp.db.update`: chỉ ghi khi `updatedAt` hiện tại bằng giá trị gửi lên, làm nguyên tử ở tầng DB (`findOneAndUpdate` với điều kiện), trả lỗi có mã (ví dụ `DB_CONFLICT`/`VERSION_CONFLICT`) khi không khớp. App đã nhận diện sẵn các mã này (`isAiLeaseConflict` trong `room-ai-lease.ts`).
- Từ chối tham số không hỗ trợ thay vì bỏ qua im lặng, để app phát hiện được khi hợp đồng API thay đổi.

**Phía app (giải pháp tạm trong lúc chờ PrivOS) — cần thiết kế riêng:**
- Đổi khóa AI theo room sang dạng "tạo mới để giành khóa" dựa trên unique index đã được thực thi: mỗi lần giành khóa là `create` một bản ghi khóa duy nhất cho room, nhả khóa bằng `delete`, khóa hết hạn được dọn bởi người giành sau. Đây là cơ chế nguyên tử duy nhất host hiện bảo đảm.
- Ngăn mở cùng một phiên tạo template ở hai tab (ví dụ: tab thứ hai chỉ xem, có nút "Tiếp quản").
- Sau mỗi lần ghi job quan trọng, đọc lại và so khớp để phát hiện bị ghi đè.

## Phía app đã làm (31/10/2026)

**Khóa phiên một chủ cho job tạo template ("phiếu bầu" dựa trên unique index)** — `src/onboarding/ai/job-session.ts`, `src/ui/onboarding/ai/ai-session.ts`:

- Mỗi lần một tab trở thành chủ phiên của job, app **tạo mới** một bản ghi trong `onboarding_ai_room_leases` (không đổi schema): `leaseKey = session:<jobId>:<n>` (n đệm 10 chữ số), `callId = 'session'`, `holderId` = token phiên của tab, `expiresAt` = 60 giây. Chủ phiên là bản ghi có n lớn nhất của job. Vì `leaseKey` là unique index, chỉ một tab tạo được một n nhất định ⇒ chuyển quyền chủ là nguyên tử dù `update` không có CAS. Tạo trùng (`E11000`) ⇒ đọc lại và trả về người thắng, không coi là lỗi.
- Gia hạn (tab chủ gửi lại mỗi 20 giây) và nhả phiên (đặt `expiresAt` về 0 khi đóng modal) chỉ `update` bản ghi của chính tab đó; một `update` chồng muộn lên bản ghi cũ vô hại vì quyền chủ chỉ xét n lớn nhất. Không bao giờ xóa hay dùng lại khóa (xóa mềm vẫn giữ khóa unique — `E11000` khi tạo lại).
- Tool `onboarding_admin_ai` có thêm `claim_session { jobId, sessionToken, takeover? }` → `{ owner, expiresAt, ownerSince }` (không lộ token của tab khác) và `release_session`. Mọi action ghi theo job (bơm AI, độ phủ/lộ trình, sửa/duyệt module, fallback, `retry_module`, tạm dừng/bật autopilot, `retry_job`, `cancel_job`, `record_attempt_cleanup`) bị từ chối với mã `SESSION_TAKEN` khi có chủ phiên còn hạn khác token gửi lên. Job chưa có phiên vẫn chạy như cũ. Còn một khe nhỏ giữa lúc kiểm tra và lúc ghi (chấp nhận được).
- Giao diện: tab thứ hai chỉ xem, có nút **Tiếp quản**; tab mất quyền dừng bơm ngay, không thử lại.

**Chưa làm (ngoài phạm vi):**
- Khóa AI theo room (`acquireRoomAiLease`, bản ghi `generation`) vẫn giành bằng `update` + `expectedUpdatedAt` ⇒ giữa **các job khác nhau** trong cùng room vẫn chưa loại trừ lẫn nhau tuyệt đối. Đề xuất "nhả khóa bằng `delete`" ở trên **không dùng được** vì xóa mềm vẫn chiếm khóa unique; nếu làm, phải theo kiểu phiếu bầu như khóa phiên (không dùng lại khóa).
- `review.ts`/`templates.ts` (cài đặt, cờ, checkpoint xuất bản) và hai Admin cùng sửa một bản nháp mở từ thư viện **không** có `jobId` nên không qua khóa phiên — vẫn last-writer-wins.
- Phát hiện thêm khi giả lập host thật trong test: tạo lại bản nháp của job đã hoàn tất sau khi bản nháp bị xóa dùng lại đúng `templateId@version` cũ ⇒ trên host thật sẽ gặp `E11000` (test `ai-autopilot.spec.ts` "materializes again when the completed job lost its template" chỉ xanh với bộ nhớ giả lập xóa cứng).

## Tiêu chí hoàn thành

- Chạy lại bảng tái hiện: bước 2, 3 trả lỗi xung đột có mã; bước 4 đúng 1/5 thành công.
- Hai tab cùng mở một phiên tạo template: chỉ một tab gửi yêu cầu AI tại một thời điểm, không có thay đổi nào bị mất.
- Sửa `docs/app-overview.md` (mục Schema bootstrap) từ "the live database must enforce…" thành trạng thái đã kiểm chứng.
