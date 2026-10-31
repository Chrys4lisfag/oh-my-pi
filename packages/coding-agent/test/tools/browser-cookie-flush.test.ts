import { describe, expect, it } from "bun:test";
import { flushNativeCookies } from "@oh-my-pi/pi-coding-agent/tools/browser/cookie-flush";
import type { CDPSession } from "puppeteer-core";

describe("native cookie commits", () => {
	it("awaits the sentinel deletion acknowledgement without exporting user cookies", async () => {
		const calls: Array<{ method: string; params: unknown }> = [];
		const deletion = Promise.withResolvers<object>();
		const deleting = Promise.withResolvers<void>();
		const session = {
			send: async (method: string, params: unknown) => {
				calls.push({ method, params });
				if (method === "Network.setCookie") return { success: true };
				if (method === "Network.deleteCookies") {
					deleting.resolve();
					return deletion.promise;
				}
				throw new Error(`Unexpected CDP command: ${method}`);
			},
		} as unknown as CDPSession;
		let settled = false;
		const flushing = flushNativeCookies(session, "__Host-omp-flush-test").then(() => {
			settled = true;
		});
		await deleting.promise;
		expect(settled).toBe(false);
		expect(calls[0]).toMatchObject({
			method: "Network.setCookie",
			params: {
				name: "__Host-omp-flush-test",
				url: "https://omp-cookie-flush.invalid/",
				path: "/",
				secure: true,
				httpOnly: true,
			},
		});
		expect(calls[1]).toEqual({
			method: "Network.deleteCookies",
			params: { name: "__Host-omp-flush-test", url: "https://omp-cookie-flush.invalid/" },
		});
		deletion.resolve({});
		await flushing;
		expect(settled).toBe(true);
	});

	it("fails when Chromium cannot create the sentinel instead of claiming a commit", async () => {
		const methods: string[] = [];
		const session = {
			send: async (method: string) => {
				methods.push(method);
				return { success: false };
			},
		} as unknown as CDPSession;
		await expect(flushNativeCookies(session, "__Host-omp-flush-test")).rejects.toThrow("refused");
		expect(methods).toEqual(["Network.setCookie"]);
	});
});
