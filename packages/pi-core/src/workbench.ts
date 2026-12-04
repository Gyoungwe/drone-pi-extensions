/**
 * The session Workbench: the current task list (written by `todo`) and short-lived working notes
 * (written by `memory_save` with `target: "workbench"`). It lives in the session as
 * `pi-core.workbench` entries, so it follows branches and both entry points read the same state.
 */
export const WORKBENCH_ENTRY = "pi-core.workbench";
/** Custom message type injected into model context after compaction to restore the active todo list. */
export const TODO_REMINDER_CUSTOM_TYPE = "todo-reminder";

export type TodoStatus = "pending" | "in_progress" | "completed";
export interface TodoItem {
	content: string;
	status: TodoStatus;
}

export interface WorkbenchMemory {
	id: string;
	title: string;
	body: string;
	createdAt: string;
}

export interface WorkbenchSnapshot {
	v: 1;
	todos: TodoItem[];
	memory: WorkbenchMemory[];
	updatedAt: string | null;
}

export const MAX_WORKBENCH_MEMORY = 50;

type BranchEntry = { type: string; customType?: string; data?: unknown };

export const emptyWorkbench = (): WorkbenchSnapshot => ({ v: 1, todos: [], memory: [], updatedAt: null });

/** The newest snapshot on the current branch; unknown versions are skipped. */
export function readWorkbench(branch: readonly BranchEntry[]): WorkbenchSnapshot {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		const data = entry?.data as Partial<WorkbenchSnapshot> | undefined;
		if (entry?.type === "custom" && entry.customType === WORKBENCH_ENTRY && data?.v === 1)
			return { v: 1, todos: data.todos ?? [], memory: data.memory ?? [], updatedAt: data.updatedAt ?? null };
	}
	return emptyWorkbench();
}

export function formatTodoList(todos: readonly TodoItem[]): string {
	return todos.map((todo, index) => `${index + 1}. [${todo.status}] ${todo.content}`).join("\n");
}

export function addWorkbenchMemory(
	snapshot: WorkbenchSnapshot,
	title: string,
	body: string,
): WorkbenchSnapshot {
	const now = new Date().toISOString();
	const memory = { id: `memory-${Date.now()}`, title: title.trim(), body: body.trim(), createdAt: now };
	if (!memory.title || !memory.body) throw new Error("Workbench notes need a name and a body");
	return { ...snapshot, memory: [...snapshot.memory, memory].slice(-MAX_WORKBENCH_MEMORY), updatedAt: now };
}
