import { updateVaultNavigation } from "./layout.js";

/** Worker payloads cross as `unknown`; `jobs` items are index-runtime.ts `jobs` rows. */
interface NavigationJob {
	kind: string;
	scope: string;
	path: string;
	key: string;
	revision: number;
}
interface NavigationService {
	binding: { vault: string };
	request(op: string, args?: Record<string, unknown>): Promise<unknown>;
}

export function updateNavigation(vault: string, path: string, heading: string, body: string) {
	return updateVaultNavigation(vault, path, heading, body);
}
export async function runNavigationMaintenance(
	service: NavigationService,
	project: string | null,
	limit = 3,
) {
	const jobs = (await service.request("jobs", { project, kind: "navigation" })) as { items: NavigationJob[] },
		out: ({ path: string; changed: boolean } | { path: string; error: string })[] = [];
	for (const item of jobs.items.filter((job) => job.kind === "navigation").slice(0, Math.min(10, limit))) {
		const rows = (await service.request("navigation", {
			project: item.scope === "shared" ? null : item.scope,
			targetPath: item.path,
		})) as { path: string }[];
		const links = rows
			.slice(0, 60)
			.filter((row) => !/[[\]|#\r\n]/.test(row.path))
			.map((row) => `- [[${row.path.slice(0, -3)}]]`);
		const body = [...links, rows.length > 60 ? "\n更多条目请使用知识检索；本页只保留短导航。" : ""].join(
			"\n",
		);
		try {
			const result = await updateNavigation(
				service.binding.vault,
				item.path,
				`# ${item.scope === "shared" ? "Shared knowledge" : item.scope}`,
				body,
			);
			if (result.changed) await service.request("changed", { paths: [item.path] });
			await service.request("completeJob", { key: item.key, revision: item.revision });
			out.push(result);
		} catch (error) {
			out.push({ path: item.path, error: (error as Error).message });
		}
	}
	return {
		navigation: out,
		semanticWikiRewritten: false,
		remaining: await service.request("jobs", { project }),
	};
}
