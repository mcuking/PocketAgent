/**
 * PocketAgent 后端 API 客户端
 *
 * 与 server.ts 契约：
 * - 所有写操作用 POST JSON
 * - 鉴权用 Bearer Token（来自 URL ?token= 或 localStorage）
 * - SSE 走 /events 推送任务与消息增量
 */

export interface ApiError {
  error: string;
}

let _token: string =
  new URLSearchParams(location.search).get('token') ||
  localStorage.getItem('pa_token') ||
  '';

export function setToken(t: string) {
  _token = t;
  if (t) localStorage.setItem('pa_token', t);
  else localStorage.removeItem('pa_token');
}

export function getToken() {
  return _token;
}

export function authHeaders(extra: Record<string, string> = {}) {
  if (!_token) return extra;
  return { ...extra, authorization: `Bearer ${_token}` };
}

export class ApiHttpError extends Error {
  status: number;
  payload: unknown;
  constructor(status: number, payload: unknown) {
    const msg =
      (payload as ApiError)?.error ||
      `HTTP ${status}`;
    super(msg);
    this.status = status;
    this.payload = payload;
  }
}

export async function api<T = unknown>(
  path: string,
  opts: RequestInit = {},
): Promise<T> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...(opts.headers as Record<string, string> | undefined),
  };
  const final = authHeaders(headers);
  const r = await fetch(path, { ...opts, headers: final });
  const text = await r.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!r.ok) throw new ApiHttpError(r.status, data);
  return data as T;
}

/** 上传文件（multipart），返回后端解析后的文本与元信息 */
export async function uploadDocument(file: File | Blob, filename: string) {
  // 后端契约：POST /upload-doc，body JSON { filename, base64 }
  const buf = await file.arrayBuffer();
  const base64 = btoa(
    new Uint8Array(buf).reduce(
      (acc, b) => acc + String.fromCharCode(b),
      '',
    ),
  );
  return api<{
    ok: boolean;
    filename: string;
    text: string;
    chars: number;
    truncated?: boolean;
  }>('/upload-doc', {
    method: 'POST',
    body: JSON.stringify({ filename, base64 }),
  });
}
