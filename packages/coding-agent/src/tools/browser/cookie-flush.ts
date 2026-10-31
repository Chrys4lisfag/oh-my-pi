import { randomUUID } from "node:crypto";
import { logger } from "@oh-my-pi/pi-utils";
import type { Browser, CDPSession, Page } from "puppeteer-core";
import { loadPuppeteer } from "./launch";

/** Native commit cadence, not a zero-loss guarantee for writes racing a crash. */
export const COOKIE_FLUSH_INTERVAL_MS = 1_000;
export const COOKIE_FLUSH_READY = "OMP native cookie flush ready";

/**
 * Chromium has no CDP FlushCookies command. Deleting an existing canonical
 * cookie calls CookieMonster::FlushStore and acknowledges its commit callback.
 * A private sentinel exercises that path without reading/replaying user cookies.
 * https://chromium.googlesource.com/chromium/src/+/main/net/cookies/cookie_monster.cc
 */
export async function flushNativeCookies(session: CDPSession, name: string): Promise<void> {
	const url = "https://omp-cookie-flush.invalid/";
	const { success } = await session.send("Network.setCookie", {
		name,
		value: "1",
		url,
		path: "/",
		secure: true,
		httpOnly: true,
		sameSite: "Strict",
		expires: Math.floor(Date.now() / 1_000) + 60,
	});
	if (!success) throw new Error("Chromium refused its cookie flush sentinel");
	await session.send("Network.deleteCookies", { name, url });
}

/** Broker-owned: remains alive when the agent disconnects; exits with Chrome. */
export async function runCookieFlushWorker(wsEndpoint: string): Promise<void> {
	const puppeteer = await loadPuppeteer();
	const browser: Browser = await puppeteer.connect({
		browserWSEndpoint: wsEndpoint,
		defaultViewport: null,
		protocolTimeout: 10_000,
	});
	const name = `__Host-omp-flush-${randomUUID()}`;
	const watched = new WeakSet<Page>();
	let stopped = false;
	let pending = false;
	let active: Promise<void> | undefined;
	let session: CDPSession | undefined;
	let sessionPage: Page | undefined;
	let failed = false;
	const flush = (): Promise<void> => {
		if (stopped) return Promise.resolve();
		if (active) {
			pending = true;
			return active;
		}
		active = (async () => {
			const pages = await browser.defaultBrowserContext().pages();
			for (const page of pages) {
				if (watched.has(page)) continue;
				watched.add(page);
				page.on("response", response => {
					if (response.headers()["set-cookie"] !== undefined) void flush();
				});
				page.on("load", () => {
					void flush();
				});
			}
			if (!session || sessionPage?.isClosed()) {
				await session?.detach().catch(() => {});
				session = undefined;
				sessionPage = pages.find(page => !page.isClosed());
				// No tab means no new page cookies. Never reopen a window the user closed.
				if (!sessionPage) return;
				session = await sessionPage.createCDPSession();
			}
			await flushNativeCookies(session, name);
			failed = false;
		})()
			.catch(async () => {
				// Never log protocol payloads: they can contain authentication material.
				if (!stopped && !failed) logger.warn("Native cookie flush failed; retrying on next interval");
				failed = true;
				await session?.detach().catch(() => {});
				session = undefined;
			})
			.finally(() => {
				active = undefined;
				if (pending && !stopped) {
					pending = false;
					void flush();
				}
			});
		return active;
	};
	browser.on("targetcreated", () => {
		void flush();
	});
	await flush();
	if (failed) {
		await browser.disconnect();
		throw new Error("Initial native cookie flush failed");
	}
	process.stdout.write(`${COOKIE_FLUSH_READY} ${wsEndpoint}\n`);
	const { promise, resolve } = Promise.withResolvers<void>();
	const timer = setInterval(() => {
		void flush();
	}, COOKIE_FLUSH_INTERVAL_MS);
	const stop = () => {
		stopped = true;
		clearInterval(timer);
		resolve();
	};
	browser.once("disconnected", stop);
	if (!browser.connected) stop();
	await promise;
}
