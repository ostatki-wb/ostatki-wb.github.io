export const SCHEDULE_HOURS = [1, 12, 24, 168];
export const SELLER_ID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

export function scheduleSellerId(token) {
  try {
    const payload = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    return typeof payload.sid === "string" && SELLER_ID.test(payload.sid) ? payload.sid.toLowerCase() : null;
  } catch {
    return null;
  }
}
