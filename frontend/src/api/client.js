// Centralised HTTP client for the FastAPI backend (/api/v1).
// Every request goes through `request`, which attaches the auth token (when the
// backend eventually issues one) and converts failures into ApiError objects
// carrying the backend's own message.

export const API_BASE = (import.meta.env.VITE_API_BASE_URL || "").replace(/\/$/, "");
export const API_PREFIX = "/api/v1";

let tokenProvider = () => null;
export function setTokenProvider(fn) {
  tokenProvider = fn;
}
let unauthorizedHandler = () => {};
export function setUnauthorizedHandler(fn) {
  unauthorizedHandler = fn;
}

export class ApiError extends Error {
  constructor(status, message, payload) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.payload = payload;
  }
}

function describeDetail(payload, status) {
  const base = describeDetailRaw(payload, status);
  if (status === 500)
    return `${base} Check the backend terminal for the error — the usual cause is MongoDB being unreachable or not running with transactions (replica set / Atlas).`;
  return base;
}

function describeDetailRaw(payload, status) {
  const detail = payload && payload.detail;
  if (typeof detail === "string") {
    if (Array.isArray(payload.errors) && payload.errors.length) {
      const lines = payload.errors.map((e) => {
        const loc = Array.isArray(e.location) ? e.location.filter((p) => p !== "body").join(".") : e.field_path || "";
        return `${loc ? loc + ": " : ""}${e.message}`;
      });
      return `${detail} ${lines.join("; ")}`;
    }
    return detail;
  }
  if (Array.isArray(detail)) {
    return detail.map((d) => d.msg || JSON.stringify(d)).join("; ");
  }
  const fallback = {
    400: "The request was invalid.",
    401: "Your session is not authorised. Please sign in again.",
    404: "The requested record was not found.",
    409: "The request conflicts with the current state of the data.",
    413: "The uploaded file is too large.",
    422: "The request failed validation.",
    500: "The server hit an unexpected error.",
    503: "The service is currently unavailable.",
  };
  return fallback[status] || `Request failed (HTTP ${status}).`;
}

export async function request(method, path, { query, json, form, signal } = {}) {
  const url = new URL(`${API_BASE}${API_PREFIX}${path}`, window.location.origin);
  if (query) {
    Object.entries(query).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, v);
    });
  }
  const headers = { Accept: "application/json" };
  const token = tokenProvider();
  if (token) headers.Authorization = `Bearer ${token}`;
  let body;
  if (json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(json);
  } else if (form) {
    body = form; // browser sets multipart boundary
  }

  let response;
  try {
    response = await fetch(url, { method, headers, body, signal });
  } catch (err) {
    if (err.name === "AbortError") throw err;
    throw new ApiError(0, "Cannot reach the server. Check that the backend is running.", null);
  }

  let payload = null;
  const text = await response.text();
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { detail: text.slice(0, 300) };
    }
  }
  if (!response.ok) {
    if (response.status === 401) unauthorizedHandler();
    throw new ApiError(response.status, describeDetail(payload, response.status), payload);
  }
  return payload;
}

export const api = {
  get: (path, query, signal) => request("GET", path, { query, signal }),
  post: (path, json, query) => request("POST", path, { json, query }),
  put: (path, json) => request("PUT", path, { json }),
  patch: (path, json) => request("PATCH", path, { json }),
  del: (path, query) => request("DELETE", path, { query }),
  upload: (path, form) => request("POST", path, { form }),
};
