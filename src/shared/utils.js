export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function jitter(center, spread = 3) {
  return center + (Math.random() - 0.5) * spread * 2;
}

export function nowIso() {
  return new Date().toISOString();
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function safeJson(buffer, fallback = null) {
  try {
    return JSON.parse(buffer.toString());
  } catch {
    return fallback;
  }
}
