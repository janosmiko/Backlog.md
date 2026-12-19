import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir } from "node:fs/promises";
import { $ } from "bun";
import { Core } from "../index.ts";
import { generateNextSubtaskId, getTaskPrefixes } from "../utils/prefix-config.ts";
import { getTestCliPath } from "./test-cli.ts";
import {
	createUniqueTestDir,
	initializeFilesystemTestProject,
	initializeTestProject,
	safeCleanup,
} from "./test-utils.ts";

const CLI_PATH = getTestCliPath();
let TEST_DIR: string;

async function setupProject(): Promise<Core> {
	const core = new Core(TEST_DIR);
	await initializeFilesystemTestProject(core, "Extra Prefixes");
	const config = await core.filesystem.loadConfig();
	if (!config) throw new Error("Expected config");
	await core.filesystem.saveConfig({ ...config, prefixes: { task: "oa" }, extraTaskPrefixes: ["inf"] });
	return core;
}

async function saveTask(core: Core, id: string, title: string, extra: Record<string, unknown> = {}): Promise<void> {
	await core.filesystem.saveTask({
		id,
		title,
		status: "To Do",
		assignee: [],
		labels: [],
		dependencies: [],
		createdDate: "2026-08-08",
		rawContent: "",
		...extra,
	});
}

async function cli(...args: string[]) {
	const result = await $`bun ${CLI_PATH} ${args}`.cwd(TEST_DIR).nothrow().quiet();
	return { code: result.exitCode, out: `${result.stdout.toString()}${result.stderr.toString()}` };
}

describe("extra task prefixes", () => {
	beforeEach(() => {
		TEST_DIR = createUniqueTestDir("extra-task-prefixes");
	});
	afterEach(async () => {
		await safeCleanup(TEST_DIR);
	});

	it("getTaskPrefixes returns the task prefix first, then extras", () => {
		expect(getTaskPrefixes({ prefixes: { task: "oa" }, extraTaskPrefixes: ["inf", "OA", "inf"] } as never)).toEqual([
			"oa",
			"inf",
		]);
		expect(getTaskPrefixes(null)).toEqual(["task"]);
	});

	it("round-trips extra_task_prefixes in the config file", async () => {
		const core = await setupProject();
		const raw = await Bun.file(core.filesystem.configFilePath).text();
		expect(raw).toContain('extra_task_prefixes: ["inf"]');
		expect((await core.filesystem.loadConfig())?.extraTaskPrefixes).toEqual(["inf"]);
	});

	it("omits the key when no extra prefixes are set", async () => {
		const core = new Core(TEST_DIR);
		await initializeFilesystemTestProject(core, "Plain");
		const raw = await Bun.file(core.filesystem.configFilePath).text();
		expect(raw).not.toContain("extra_task_prefixes");
	});

	it("lists active, completed and archived tasks under every accepted prefix", async () => {
		const core = await setupProject();
		await saveTask(core, "OA-1428", "Jira task");
		await saveTask(core, "INF-3", "No ticket");
		await Bun.write(
			`${core.filesystem.completedTasksDir}/inf-8 - Done-one.md`,
			"---\nid: INF-8\ntitle: Done one\nstatus: Done\n---\n",
		);
		await Bun.write(
			`${core.filesystem.archiveTasksDir}/inf-9 - Archived.md`,
			"---\nid: INF-9\ntitle: Archived\nstatus: To Do\n---\n",
		);
		expect((await core.filesystem.listTasks()).map((t) => t.id).sort()).toEqual(["INF-3", "OA-1428"]);
		expect((await core.filesystem.listArchivedTasks("completed")).map((t) => t.id)).toEqual(["INF-8"]);
		expect((await core.filesystem.listArchivedTasks("archived")).map((t) => t.id)).toEqual(["INF-9"]);
	});

	it("views tasks of both prefixes and resolves cross-prefix parents", async () => {
		const core = await setupProject();
		await saveTask(core, "INF-3", "No ticket");
		await saveTask(core, "OA-1428", "Jira task");
		await saveTask(core, "OA-1428.2", "Sub", { parentTaskId: "OA-1428", dependencies: ["INF-3"] });
		for (const id of ["INF-3", "inf-3", "OA-1428.2"]) {
			const view = await cli("task", "view", id, "--plain");
			expect(view.code).toBe(0);
			expect(view.out).toContain(id.toUpperCase());
		}
		const list = await cli("task", "list", "--plain");
		expect(list.out).toContain("OA-1428");
		expect(list.out).toContain("INF-3");
	});

	it("fails closed on a bare number that matches two prefixes, but not when unique", async () => {
		const core = await setupProject();
		await saveTask(core, "OA-7", "Jira seven");
		await saveTask(core, "INF-7", "Inf seven");
		await saveTask(core, "INF-3", "Inf three");
		const ambiguous = await cli("task", "view", "7", "--plain");
		expect(ambiguous.code).not.toBe(0);
		expect(ambiguous.out).toContain("ambiguous");
		const unique = await cli("task", "view", "3", "--plain");
		expect(unique.code).toBe(0);
		expect(unique.out).toContain("INF-3");
	});

	it("allocates new tasks under task_prefix and subtasks under the parent prefix", async () => {
		const core = await setupProject();
		await saveTask(core, "INF-3", "No ticket");
		await saveTask(core, "OA-5", "Jira five");
		const created = await cli("task", "create", "Fresh");
		expect(created.out).toMatch(/Created task OA-6\b/);
		const sub = await cli("task", "create", "Child", "--parent", "INF-3");
		expect(sub.code).toBe(0);
		expect(sub.out).toMatch(/Created task INF-3\.1\b/);
		expect(sub.out).not.toContain("OA-INF");
	});

	it("gets and sets extraTaskPrefixes through the config command", async () => {
		await setupProject();
		expect((await cli("config", "get", "extraTaskPrefixes")).out.trim()).toBe("inf");
		expect((await cli("config", "set", "extraTaskPrefixes", "inf,ops")).code).toBe(0);
		expect((await cli("config", "get", "extraTaskPrefixes")).out.trim()).toBe("inf, ops");
		expect((await cli("config", "set", "extraTaskPrefixes", "doc")).code).not.toBe(0);
	});

	it("generateNextSubtaskId keeps the parent's prefix", () => {
		expect(generateNextSubtaskId(["INF-3", "INF-3.1"], "INF-3", "oa")).toBe("INF-3.2");
		expect(generateNextSubtaskId(["OA-5"], "5", "oa")).toBe("OA-5.1");
	});

	it("allocates subtasks for a draft promoted under an extra-prefix parent", async () => {
		const core = await setupProject();
		await saveTask(core, "INF-3", "No ticket");
		expect(await core.generateNextId(undefined, "INF-3")).toBe("INF-3.1");
	});

	it("sees uncommitted extra-prefix subtasks in other worktrees", async () => {
		await mkdir(TEST_DIR, { recursive: true });
		await $`git init -b main`.cwd(TEST_DIR).quiet();
		const core = new Core(TEST_DIR);
		await initializeTestProject(core, "Worktree Extra", true);
		const config = await core.filesystem.loadConfig();
		if (!config) throw new Error("Expected config");
		await core.filesystem.saveConfig({ ...config, prefixes: { task: "oa" }, extraTaskPrefixes: ["inf"] });
		await saveTask(core, "INF-3", "No ticket");
		await $`git add -A`.cwd(TEST_DIR).quiet();
		await $`git commit -qm init`.cwd(TEST_DIR).quiet();
		const wt = `${TEST_DIR}-wt`;
		await $`git worktree add -q ${wt} -b other`.cwd(TEST_DIR).quiet();
		try {
			await saveTask(new Core(wt), "INF-3.1", "Child in worktree");
			expect(await core.generateNextId(undefined, "INF-3")).toBe("INF-3.2");
		} finally {
			await safeCleanup(wt);
		}
	});

	it("rejects invalid extra_task_prefixes on config load", async () => {
		const core = await setupProject();
		const path = core.filesystem.configFilePath;
		for (const bad of ['["doc"]', '["oa"]', '["a1"]']) {
			const raw = (await Bun.file(path).text()).replace(/extra_task_prefixes: .*/, `extra_task_prefixes: ${bad}`);
			await Bun.write(path, raw);
			await expect(new Core(TEST_DIR).filesystem.loadConfig()).rejects.toThrow(/extra_task_prefixes/);
		}
	});
});
