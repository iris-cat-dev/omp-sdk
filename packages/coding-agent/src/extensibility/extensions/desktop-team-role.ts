export interface DesktopTeamWorkerOptions {
	readOnly: boolean;
}

const READ_TOOLS = ["read", "glob", "grep", "ask"] as const;
const WORKER_TOOLS = [...READ_TOOLS, "edit", "write", "bash"] as const;
const SHARED_TEAM_TOOLS = ["team_list", "team_send_message", "team_read_mailbox", "team_notes"] as const;
const DELEGATION_TEAM_TOOLS = ["team_dispatch", "team_followup", "team_cancel_worker"] as const;
const WORKER_TEAM_TOOLS = [
	...SHARED_TEAM_TOOLS,
	...DELEGATION_TEAM_TOOLS,
	"team_checkpoint",
	"team_submit_review",
] as const;
const LEAD_TEAM_TOOLS = [...SHARED_TEAM_TOOLS, ...DELEGATION_TEAM_TOOLS, "team_wait_for_user", "team_finish"] as const;

export function desktopTeamWorkerToolNames(readOnly: boolean): readonly string[] {
	return readOnly ? READ_TOOLS : WORKER_TOOLS;
}

export function desktopTeamHostToolNames(role: "lead" | "worker"): readonly string[] {
	return role === "lead" ? LEAD_TEAM_TOOLS : WORKER_TEAM_TOOLS;
}

export type DesktopTeamToolOrigin = "builtin" | "rpc-host";

export function isDesktopTeamTool(
	name: string,
	origin: DesktopTeamToolOrigin | undefined,
	role: "lead" | "worker",
	readOnly: boolean,
): boolean {
	if (origin === "rpc-host") return desktopTeamHostToolNames(role).includes(name);
	return origin === "builtin" && desktopTeamWorkerToolNames(role === "lead" || readOnly).includes(name);
}
