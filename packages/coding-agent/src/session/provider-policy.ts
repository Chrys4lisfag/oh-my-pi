import type { Agent, StreamFn } from "@oh-my-pi/pi-agent-core";
import type { ApiKey, ApiKeyResolver } from "@oh-my-pi/pi-ai/auth-retry";
import type { Model } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { ApiKeyResolverModel, ApiKeyResolverOptions } from "../config/api-key-resolver";
import type { ModelRegistry } from "../config/model-registry";
import type { SessionManager } from "./session-manager";

export const PROVIDER_POLICY_ENTRY_TYPE = "session_provider_policy";
const policyKey = Symbol("sessionProviderPolicy");

interface ProviderPolicyScope {
	current: SessionProviderPolicy;
}

const policyScopes = new WeakMap<SessionManager, ProviderPolicyScope>();

export class ProviderForbiddenError extends Error {
	constructor(provider: string) {
		super(
			`Provider "${provider}" is forbidden in this session. Select another model or allow the provider with /provider forbid.`,
		);
		this.name = "ProviderForbiddenError";
	}
}

export function getSessionProviderPolicy(registry: ModelRegistry): SessionProviderPolicy | undefined {
	return Reflect.get(registry, policyKey) as SessionProviderPolicy | undefined;
}

function providerIds(value: unknown): string[] {
	if (
		!Array.isArray(value) ||
		!value.every((id): id is string => typeof id === "string" && id.length > 0 && id.trim() === id)
	) {
		throw new Error("Invalid session provider policy: expected provider identifiers.");
	}
	return [...new Set(value)].sort();
}

/** Branch-local restrictions over a shared catalog, with non-widening child inheritance. */
export class SessionProviderPolicy {
	readonly #sessionManager: SessionManager;
	readonly #sourceRegistry: ModelRegistry;
	readonly #scope: ProviderPolicyScope;
	readonly #parent: ProviderPolicyScope | undefined;
	readonly #parentForbiddenProviders: (() => readonly string[]) | undefined;
	readonly #inherited: readonly string[];
	#local: readonly string[] = [];
	#branchInherited: readonly string[] = [];
	#snapshot: readonly string[] | undefined;
	#parentSnapshot: readonly string[] | undefined;
	#forbidden = new Set<string>();
	readonly #registries = new WeakMap<ModelRegistry, ModelRegistry>();

	constructor(
		sessionManager: SessionManager,
		registry: ModelRegistry,
		inherited: readonly string[] = [],
		parentForbiddenProviders?: () => readonly string[],
	) {
		this.#sessionManager = sessionManager;
		this.#sourceRegistry = registry;
		const parent = getSessionProviderPolicy(registry);
		this.#parent = parent ? parent.#scope : undefined;
		this.#parentForbiddenProviders = parentForbiddenProviders;
		const previousScope = policyScopes.get(sessionManager);
		this.#scope = previousScope ?? { current: this };
		this.syncFromBranch();
		this.#inherited = previousScope
			? previousScope.current.#inherited
			: providerIds([...inherited, ...(this.#getParentForbiddenProviders() ?? [])]);
		this.persistInheritance();
		this.#scope.current = this;
		policyScopes.set(sessionManager, this.#scope);
	}

	createReviveBinding(): (sessionManager: SessionManager) => void {
		const scope = this.#scope;
		return sessionManager => policyScopes.set(sessionManager, scope);
	}

	async findModelForSessionSwitch(provider: string, id: string): Promise<Model | undefined> {
		const model = this.#sourceRegistry.find(provider, id);
		if (model) return model;
		await this.#sourceRegistry.awaitBackgroundRefresh();
		return this.#sourceRegistry.find(provider, id);
	}

	syncFromBranch(): void {
		this.#local = [];
		this.#branchInherited = [];
		for (const entry of this.#sessionManager.getBranch()) {
			if (entry.type !== "custom" || entry.customType !== PROVIDER_POLICY_ENTRY_TYPE) continue;
			if (!isRecord(entry.data)) throw new Error("Invalid session provider policy entry.");
			this.#local = providerIds(entry.data.forbiddenProviders);
			this.#branchInherited = providerIds(entry.data.inheritedProviders ?? []);
		}
		this.#snapshot = undefined;
	}

	persistInheritance(): void {
		if (
			[...this.#inherited, ...(this.#getParentForbiddenProviders() ?? [])].some(
				provider => !this.#branchInherited.includes(provider),
			)
		)
			this.#persist();
	}

	#getParentForbiddenProviders(): readonly string[] | undefined {
		const parent = this.#parent?.current.getForbiddenProviders();
		const external = this.#parentForbiddenProviders?.();
		if (!external) return parent;
		const providers = providerIds([...(parent ?? []), ...external]);
		return this.#parentSnapshot?.length === providers.length &&
			providers.every((provider, index) => provider === this.#parentSnapshot?.[index])
			? this.#parentSnapshot
			: providers;
	}

	getForbiddenProviders(): readonly string[] {
		const parent = this.#getParentForbiddenProviders();
		if (!this.#snapshot || parent !== this.#parentSnapshot) {
			this.#parentSnapshot = parent;
			this.#snapshot = Object.freeze(
				providerIds([...this.#local, ...this.#inherited, ...this.#branchInherited, ...(parent ?? [])]),
			);
			this.#forbidden = new Set(this.#snapshot);
		}
		return this.#snapshot;
	}

	isProviderForbidden(provider: string): boolean {
		this.getForbiddenProviders();
		return this.#forbidden.has(provider);
	}

	assertAllowed(provider: string): void {
		if (this.isProviderForbidden(provider)) throw new ProviderForbiddenError(provider);
	}

	getForbiddableProviders(): string[] {
		return providerIds([
			...this.getForbiddenProviders(),
			...(this.#parent?.current.getForbiddableProviders() ?? []),
			...this.#sourceRegistry.getAll("all").map(model => model.provider),
			...this.#sourceRegistry.getDiscoverableProviders(),
			...this.#sourceRegistry.authStorage.credentials.list().map(row => row.provider),
		]);
	}

	setForbiddenProviders(providers: readonly string[]): void {
		const requested = providerIds(providers);
		const known = new Set(this.getForbiddableProviders());
		for (const provider of requested) {
			if (!known.has(provider)) throw new Error(`Unknown provider "${provider}".`);
		}
		const inherited = new Set([
			...this.#inherited,
			...this.#branchInherited,
			...(this.#getParentForbiddenProviders() ?? []),
		]);
		const next = requested.filter(provider => !inherited.has(provider));
		if (next.length === this.#local.length && next.every((provider, index) => provider === this.#local[index]))
			return;
		this.#local = next;
		this.#snapshot = undefined;
		this.#persist();
	}

	#persist(): void {
		this.#branchInherited = providerIds([
			...this.#inherited,
			...this.#branchInherited,
			...(this.#getParentForbiddenProviders() ?? []),
		]);
		this.#sessionManager.appendCustomEntry(PROVIDER_POLICY_ENTRY_TYPE, {
			forbiddenProviders: [...this.#local],
			inheritedProviders: [...this.#branchInherited],
		});
	}

	guardApiKey(provider: string, key: ApiKey | undefined): ApiKey | undefined {
		this.assertAllowed(provider);
		if (typeof key !== "function") return key;
		return context => {
			this.assertAllowed(provider);
			const result = key(context);
			// A seeded resolver answers synchronously; keep that, and recheck the policy after any wait.
			if (!(result instanceof Promise)) return result;
			return result.then(resolved => {
				this.assertAllowed(provider);
				return resolved;
			});
		};
	}

	guardGetApiKey(getApiKey: NonNullable<Agent["getApiKey"]>): NonNullable<Agent["getApiKey"]> {
		return async model => {
			this.assertAllowed(model.provider);
			return this.guardApiKey(model.provider, await getApiKey(model));
		};
	}

	guardStream(stream: StreamFn): StreamFn {
		return (model, context, options) => {
			this.assertAllowed(model.provider);
			return stream(
				model,
				context,
				options?.apiKey === undefined
					? options
					: {
							...options,
							apiKey: this.guardApiKey(model.provider, options.apiKey),
						},
			);
		};
	}

	registry(target: ModelRegistry): ModelRegistry {
		if (getSessionProviderPolicy(target) === this) return target;
		const existing = this.#registries.get(target);
		if (existing) return existing;
		const filtered = new WeakMap<Model[], { providers: readonly string[]; models: Model[] }>();
		const filter = (models: Model[]): Model[] => {
			const providers = this.getForbiddenProviders();
			if (providers.length === 0) return models;
			const cached = filtered.get(models);
			if (cached?.providers === providers) return cached.models;
			const allowed = models.filter(model => !this.#forbidden.has(model.provider));
			filtered.set(models, { providers, models: allowed });
			return allowed;
		};
		const scoped: Partial<ModelRegistry> = {
			getAll: kind => filter(target.getAll(kind)),
			getAvailable: kind => filter(target.getAvailable(kind)),
			getAvailableForProviders: (providers, kind) =>
				filter(
					target.getAvailableForProviders(
						new Set([...providers].filter(provider => !this.isProviderForbidden(provider))),
						kind,
					),
				),
			getProviderModels: provider =>
				this.isProviderForbidden(provider) ? [] : filter(target.getProviderModels(provider)),
			find: (provider, id) => {
				if (this.isProviderForbidden(provider)) return undefined;
				const model = target.find(provider, id);
				return model && !this.isProviderForbidden(model.provider) ? model : undefined;
			},
			hasProvider: provider => !this.isProviderForbidden(provider) && target.hasProvider(provider),
			hasConfiguredAuth: model => !this.isProviderForbidden(model.provider) && target.hasConfiguredAuth(model),
			hasConcreteAuth: provider => !this.isProviderForbidden(provider) && target.hasConcreteAuth(provider),
			getDiscoverableProviders: () =>
				target.getDiscoverableProviders().filter(provider => !this.isProviderForbidden(provider)),
			getDiscoveryProviderId: provider => {
				const id = target.getDiscoveryProviderId(provider);
				return id && !this.isProviderForbidden(id) ? id : undefined;
			},
			getProviderDiscoveryState: provider =>
				this.isProviderForbidden(provider) ? undefined : target.getProviderDiscoveryState(provider),
			isProviderDiscoveryPending: provider =>
				!this.isProviderForbidden(provider) && target.isProviderDiscoveryPending(provider),
			refreshProvider: (provider, strategy, options) => {
				this.assertAllowed(target.getDiscoveryProviderId(provider) ?? provider);
				return target.refreshProvider(provider, strategy, options);
			},
			refreshDiscoverableProviders: (providers, strategy) =>
				target.refreshDiscoverableProviders(
					[...providers].filter(
						provider => !this.isProviderForbidden(target.getDiscoveryProviderId(provider) ?? provider),
					),
					strategy,
				),
			refreshSelectedModelMetadata: async model => {
				this.assertAllowed(model.provider);
				const refreshed = await target.refreshSelectedModelMetadata(model);
				this.assertAllowed(refreshed.provider);
				return refreshed;
			},
			getProviderHeaders: async provider => {
				this.assertAllowed(provider);
				const headers = await target.getProviderHeaders(provider);
				this.assertAllowed(provider);
				return headers;
			},
			resolveModelHeaders: async (model, signal) => {
				this.assertAllowed(model.provider);
				const headers = await target.resolveModelHeaders(model, signal);
				this.assertAllowed(model.provider);
				return headers;
			},
			getApiKey: async (model, sessionId, options) => {
				this.assertAllowed(model.provider);
				const key = await target.getApiKey(model, sessionId, options);
				this.assertAllowed(model.provider);
				return key;
			},
			getApiKeyForProvider: async (provider, sessionId, options) => {
				this.assertAllowed(provider);
				const key = await target.getApiKeyForProvider(provider, sessionId, options);
				this.assertAllowed(provider);
				return key;
			},
			getApiKeyWithCredentialForProvider: async (provider, sessionId, options) => {
				this.assertAllowed(provider);
				const key = await target.getApiKeyWithCredentialForProvider(provider, sessionId, options);
				this.assertAllowed(provider);
				return key;
			},
			getApiKeyAndHeaders: async model => {
				this.assertAllowed(model.provider);
				const auth = await target.getApiKeyAndHeaders(model);
				this.assertAllowed(model.provider);
				return auth;
			},
			resolver: ((model: string | ApiKeyResolverModel, options?: ApiKeyResolverOptions | string): ApiKeyResolver => {
				const provider = typeof model === "string" ? model : model.provider;
				this.assertAllowed(provider);
				const resolver =
					typeof model === "string"
						? target.resolver(model, typeof options === "string" ? { sessionId: options } : options)
						: target.resolver(model, typeof options === "string" ? options : options?.sessionId);
				return this.guardApiKey(provider, resolver) as ApiKeyResolver;
			}) as ModelRegistry["resolver"],
		};
		const bound = new Map<PropertyKey, unknown>();
		const proxy = new Proxy(target, {
			get: (object, property) => {
				const current = this.#scope.current;
				if (property === policyKey) return current;
				if (current !== this) return Reflect.get(current.registry(target), property);
				if (Object.hasOwn(scoped, property)) return scoped[property as keyof ModelRegistry];
				const value: unknown = Reflect.get(object, property, object);
				if (typeof value !== "function") return value;
				if (!bound.has(property)) bound.set(property, value.bind(object));
				return bound.get(property);
			},
		});
		this.#registries.set(target, proxy);
		return proxy;
	}
}
