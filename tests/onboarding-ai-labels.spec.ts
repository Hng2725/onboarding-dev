import { describe, expect, it } from 'vitest';

import {
  BLOCK_KIND_LABELS,
  QUESTION_LEVEL_LABELS,
  vietnameseErrorMessage,
} from '../src/ui/onboarding/ai/ai-labels';

describe('ai labels', () => {
  it('never surfaces an English server message', () => {
    expect(vietnameseErrorMessage(Object.assign(new Error('Outline revision conflict.'), { code: 'OPERATION_CONFLICT' }))).toBe('Dữ liệu vừa thay đổi. Hãy thử lại.');
    expect(vietnameseErrorMessage(new Error('Lesson is not ready for approval.'))).toBe('Không thể hoàn tất yêu cầu AI.');
    expect(vietnameseErrorMessage(Object.assign(new Error('x'), { code: 'WHATEVER' }))).toBe('Không thể hoàn tất yêu cầu AI. (mã WHATEVER)');
    expect(vietnameseErrorMessage(new Error('Tài liệu vượt quá giới hạn.'))).toBe('Tài liệu vượt quá giới hạn.');
  });
  it('explains a REVIEW_INVALID rejection in Vietnamese instead of showing the raw code', () => {
    const message = vietnameseErrorMessage(Object.assign(new Error('Change and approve module content in the module workspace first.'), { code: 'REVIEW_INVALID' }));
    expect(message).toBe('Không thể áp dụng thao tác này cho bản nháp. Hãy chỉnh sửa trực tiếp module.');
    expect(message).not.toContain('REVIEW_INVALID');
  });
  it('explains a template that is no longer a draft in Vietnamese', () => {
    const message = 'Template này không còn ở trạng thái bản nháp nên không thể xuất bản. Hãy tạo hoặc mở bản nháp khác.';
    expect(vietnameseErrorMessage(Object.assign(new Error('Only draft or published AI templates can be edited.'), { code: 'TEMPLATE_INVALID' }))).toBe(message);
    expect(vietnameseErrorMessage(Object.assign(new Error('Only a draft can be published.'), { code: 'TEMPLATE_CONFLICT' }))).toBe(message);
  });
  it('explains a session another tab owns in Vietnamese, whatever the server wrote', () => {
    expect(vietnameseErrorMessage(Object.assign(new Error('Session owned elsewhere.'), { code: 'SESSION_TAKEN' })))
      .toBe('Phiên tạo template này đang được mở ở tab hoặc máy khác.');
  });
  it('explains an SDK tool-call timeout as a slow server', () => {
    expect(vietnameseErrorMessage(new Error('tools/call timeout'))).toBe('Máy chủ phản hồi chậm. Hãy bấm Thử lại.');
  });
  it('labels every block kind and question level in Vietnamese', () => {
    expect(BLOCK_KIND_LABELS.concept).toBe('Khái niệm');
    expect(QUESTION_LEVEL_LABELS.procedure).toBe('Quy trình');
  });
});
