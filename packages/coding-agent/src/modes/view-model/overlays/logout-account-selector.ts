export type LogoutAccountAction = "sign-out-local" | "disconnect";

export interface LogoutAccount {
	credentialId: number;
	provider: string;
	label: string;
	detail: string;
	type: "api_key" | "oauth";
	active: boolean;
	/** Routing-disabled credentials remain visible for usage and logout. */
	routingDisabled?: boolean;
	/** Undefined keeps automatic account selection. Higher priorities win. */
	priority?: number;
	connection?: {
		disconnectLabel: string;
		manage?: { label: string; url: string };
	};
}
