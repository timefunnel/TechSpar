import { API_BASE, authFetch, type ApiResponse } from "./client";
import { CopilotSessionSummarySchema, CopilotSessionViewSchema, type CopilotSessionSummary, type CopilotSessionView } from '@techspar/contracts';

async function savedJson(path: string, signal?: AbortSignal): Promise<unknown> {
  const response = await authFetch(`${API_BASE}${path}`, { signal });
  const body = await response.json();
  if (!response.ok) throw new Error(typeof body.detail === 'string' ? body.detail : '读取已保存会话失败');
  return body;
}
export async function getCopilotSession(sessionId: string, signal?: AbortSignal): Promise<CopilotSessionView> {
  return CopilotSessionViewSchema.parse(await savedJson(`/copilot/sessions/${encodeURIComponent(sessionId)}`, signal));
}
export async function listCopilotSessions(prepId: string, signal?: AbortSignal): Promise<CopilotSessionSummary[]> {
  return CopilotSessionSummarySchema.array().parse(await savedJson(`/copilot/prep/${encodeURIComponent(prepId)}/sessions`, signal));
}

/** 列出所有 Prep 会话 */
export async function listCopilotPreps(): Promise<
  ApiResponse<"/api/copilot/preps", "get">
> {
  const res = await authFetch(`${API_BASE}/copilot/preps`);
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

/** 删除 Prep 会话 */
export async function deleteCopilotPrep(
  prepId: string
): Promise<ApiResponse<"/api/copilot/prep/{prep_id}", "delete">> {
  const res = await authFetch(`${API_BASE}/copilot/prep/${prepId}`, {
    method: "DELETE",
  });
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

interface StartCopilotPrepOptions {
  requestId: string;
  jdText: string;
  company?: string;
  position?: string;
}

/** 启动 Copilot Prep Phase */
export async function startCopilotPrep({
  requestId,
  jdText,
  company,
  position,
}: StartCopilotPrepOptions): Promise<ApiResponse<"/api/copilot/prep", "post">> {
  const form = new FormData();
  form.append("request_id", requestId);
  form.append("jd_text", jdText);
  if (company) form.append("company", company);
  if (position) form.append("position", position);

  const res = await authFetch(`${API_BASE}/copilot/prep`, {
    method: "POST",
    body: form,
  });
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

export async function retryCopilotPrepBinding(prepId: string, requestId: string, expectedAttempt: number): Promise<ApiResponse<"/api/copilot/prep/{prep_id}/retry", "post">> {
  const res = await authFetch(`${API_BASE}/copilot/prep/${prepId}/retry`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ request_id: requestId, expected_attempt: expectedAttempt }),
  });
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

/** 查询 Prep 进度 */
export async function getCopilotPrepStatus(
  prepId: string
): Promise<ApiResponse<"/api/copilot/prep/{prep_id}", "get">> {
  const res = await authFetch(`${API_BASE}/copilot/prep/${prepId}`);
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

/** 获取策略树 */
export async function getCopilotStrategyTree(
  prepId: string
): Promise<ApiResponse<"/api/copilot/prep/{prep_id}/tree", "get">> {
  const res = await authFetch(`${API_BASE}/copilot/prep/${prepId}/tree`);
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}
