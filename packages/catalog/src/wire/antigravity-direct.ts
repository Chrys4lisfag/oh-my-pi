/**
 * Addresses shared by the `antigravity-direct` transport and its discovery.
 *
 * Every request of this provider goes to the local `agynative` relay, which
 * re-sends it to Google the way the Antigravity CLI would. The relay listens
 * on a port chosen at start, so callers address it through
 * {@link AGY_RELAY_ORIGIN} and a relay-aware fetch substitutes the real one.
 */
export const AGY_RELAY_ORIGIN = "http://agynative.invalid";

/** Lists the single-name models the signed-in account is offered. */
export const AGY_RELAY_MODELS_PATH = "/agy/models";
/** Returns the account's quota summary as the Antigravity CLI reads it. */
export const AGY_RELAY_QUOTA_PATH = "/agy/quota";

/** Google's backend, recorded on models for display; requests never go there directly. */
export const ANTIGRAVITY_NATIVE_BASE_URL = "https://daily-cloudcode-pa.googleapis.com";
