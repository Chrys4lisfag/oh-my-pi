import { parseRelayAccount, relayFetch } from "../providers/antigravity-direct/relay";
import type { ProviderTransport } from "./build";

/** Model discovery reads the account's roster through the relay, never from Google directly. */
export const antigravityDirectTransport: ProviderTransport = {
	prepareModelDiscovery: config => {
		const account = parseRelayAccount(config.apiKey);
		if (!account) return { ...config, authenticated: false };
		return { ...config, apiKey: account.token, fetch: relayFetch(account, config.fetch), authenticated: true };
	},
};
