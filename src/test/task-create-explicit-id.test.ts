import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readdir } from "node:fs/promises";
import { $ } from "bun";
import { Core } from "../index.ts";
import { getTestCliPath } from "./test-cli.ts";
import { createUniqueTestDir, initializeFilesystemTestProject, safeCleanup } from "./test-utils.ts";

const CLI_PATH = getTestCliPath();
let TEST_DIR: string;
let core: Core;

async function cli(...args: string[]) {
	const result = await $`bun ${CLI_PATH} ${args}`.cwd(TEST_DIR).nothrow().quiet();
	return { code: result.exitCode, out: `${result.stdout.toString()}${result.stderr.toString()}` };
}

async function saveTask(id: string, title: string): Promise<void> {
	await core.filesystem.saveTask({
		id,
		title,
		status: "To Do",
		assignee: [],
		labels: [],
		dependencies: [],
		createdDate: "2026-08-08",
		rawContent: "",
	});
}

async function taskFiles(): Promise<string[]> {
	return (await readdir(core.filesystem.tasksDir)).sort();
}

describe("task create --id", () => {
	beforeEach(async () => {
		TEST_DIR = createUniqueTestDir("task-create-explicit-id");
		core = new Core(TEST_DIR);
		await initializeFilesystemTestProject(core, "Explicit Id");
		const config = await core.filesystem.loadConfig();
		if (!config) throw new Error("Expected config");
		await core.filesystem.saveConfig({ ...config, prefixes: { task: "oa" }, extraTaskPrefixes: ["inf"] });
	});
	afterEach(async () => {
		await safeCleanup(TEST_DIR);
	});

	it("creates the task under the given id", async () => {
		const result = await cli("task", "create", "x", "--id", "OA-1447");
		expect(result.code).toBe(0);
		expect(result.out).toMatch(/Created task OA-1447\b/);
		expect(await taskFiles()).toEqual(["oa-1447 - x.md"]);
		expect((await core.filesystem.loadTask("OA-1447"))?.id).toBe("OA-1447");
	});

	it("accepts an extra prefix and a lowercase id", async () => {
		const result = await cli("task", "create", "x", "--id", "inf-4");
		expect(result.out).toMatch(/Created task INF-4\b/);
		expect(await taskFiles()).toEqual(["inf-4 - x.md"]);
		expect((await core.filesystem.loadTask("INF-4"))?.id).toBe("INF-4");
	});

	it("leaves normal allocation unchanged", async () => {
		await cli("task", "create", "x", "--id", "OA-1447");
		const next = await cli("task", "create", "y");
		expect(next.out).toMatch(/Created task OA-1448\b/);
	});

	it("rejects an id that exists in active, completed or archived tasks", async () => {
		await saveTask("OA-1", "active");
		await Bun.write(
			`${core.filesystem.completedTasksDir}/oa-2 - done.md`,
			"---\nid: OA-2\ntitle: done\nstatus: Done\n---\n",
		);
		await Bun.write(
			`${core.filesystem.archiveTasksDir}/oa-3 - old.md`,
			"---\nid: OA-3\ntitle: old\nstatus: To Do\n---\n",
		);
		for (const id of ["OA-1", "oa-2", "OA-3"]) {
			const result = await cli("task", "create", "dup", "--id", id);
			expect(result.code).not.toBe(0);
			expect(result.out).toContain("already exists");
		}
		expect(await taskFiles()).toEqual(["oa-1 - active.md"]);
	});

	it("rejects an unknown prefix and malformed ids", async () => {
		const unknown = await cli("task", "create", "x", "--id", "ZZ-5");
		expect(unknown.code).not.toBe(0);
		expect(unknown.out).toContain("prefix");
		for (const id of ["OA-", "OA-x", "1447", "OA-1.", "OA-1..2"]) {
			const bad = await cli("task", "create", "x", "--id", id);
			expect(bad.code).not.toBe(0);
			expect(bad.out).toContain("Invalid task ID");
		}
		expect(await taskFiles()).toEqual([]);
	});

	it("treats unparsable files in tasks, completed and archive as occupying their id", async () => {
		await Bun.write(`${core.filesystem.tasksDir}/oa-10 - broken.md`, "not frontmatter");
		await Bun.write(`${core.filesystem.completedTasksDir}/oa-11 - broken.md`, "not frontmatter");
		await Bun.write(`${core.filesystem.archiveTasksDir}/inf-12 - broken.md`, "not frontmatter");
		for (const id of ["OA-10", "OA-11", "INF-12"]) {
			const result = await cli("task", "create", "dup", "--id", id);
			expect(result.code).not.toBe(0);
			expect(result.out).toContain("already exists");
		}
		expect(await taskFiles()).toEqual(["oa-10 - broken.md"]);
	});

	it("writes the canonical id: bare without padding, padded with zeroPaddedIds", async () => {
		const bare = await cli("task", "create", "x", "--id", "OA-01447");
		expect(bare.out).toMatch(/Created task OA-1447\b/);
		expect(await taskFiles()).toEqual(["oa-1447 - x.md"]);
		const dup = await cli("task", "create", "y", "--id", "OA-1447");
		expect(dup.code).not.toBe(0);

		const config = await core.filesystem.loadConfig();
		if (!config) throw new Error("Expected config");
		await core.filesystem.saveConfig({ ...config, zeroPaddedIds: 4 });
		const padded = await cli("task", "create", "z", "--id", "OA-5");
		expect(padded.out).toMatch(/Created task OA-0005\b/);
		expect((await core.filesystem.loadTask("OA-0005"))?.id).toBe("OA-0005");
		const sub = await cli("task", "create", "s", "--id", "OA-005.01", "--parent", "OA-0005");
		expect(sub.out).toMatch(/Created task OA-0005\.1\b/);
		expect(await taskFiles()).toContain("oa-0005.1 - s.md");
	});

	it("rejects --id with --draft", async () => {
		const result = await cli("task", "create", "x", "--id", "OA-5", "--draft");
		expect(result.code).not.toBe(0);
		expect(result.out).toContain("draft");
	});

	it("requires a matching parent for a dotted id", async () => {
		await saveTask("OA-1447", "parent");
		await saveTask("OA-9", "other");
		const noParent = await cli("task", "create", "x", "--id", "OA-1447.1");
		expect(noParent.code).not.toBe(0);
		const wrongParent = await cli("task", "create", "x", "--id", "OA-1447.1", "--parent", "OA-9");
		expect(wrongParent.code).not.toBe(0);
		expect(await taskFiles()).toEqual(["oa-1447 - parent.md", "oa-9 - other.md"]);
		const ok = await cli("task", "create", "x", "--id", "OA-1447.1", "--parent", "OA-1447");
		expect(ok.code).toBe(0);
		expect(ok.out).toMatch(/Created task OA-1447\.1\b/);
	});

	it("rejects a dotted id whose parent prefix differs from the --parent prefix", async () => {
		await saveTask("INF-1", "other prefix");
		const result = await cli("task", "create", "x", "--id", "OA-1.1", "--parent", "INF-1");
		expect(result.code).not.toBe(0);
		expect(await taskFiles()).toEqual(["inf-1 - other-prefix.md"]);
	});

	it("rejects a non-dotted id together with --parent", async () => {
		await saveTask("OA-1447", "parent");
		const result = await cli("task", "create", "x", "--id", "OA-5", "--parent", "OA-1447");
		expect(result.code).not.toBe(0);
		expect(await taskFiles()).toEqual(["oa-1447 - parent.md"]);
	});

	it("lets only one of two concurrent creates claim the id", async () => {
		const results = await Promise.all([
			cli("task", "create", "a", "--id", "OA-77"),
			cli("task", "create", "b", "--id", "OA-77"),
		]);
		expect(results.filter((r) => r.code === 0)).toHaveLength(1);
		expect((await taskFiles()).filter((f) => f.startsWith("oa-77 "))).toHaveLength(1);
	});

	it("is listed in create help", async () => {
		expect((await cli("task", "create", "--help")).out).toContain("--id <taskId>");
	});
});
