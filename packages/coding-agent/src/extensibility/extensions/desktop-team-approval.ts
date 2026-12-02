import { AsyncLocalStorage } from "node:async_hooks";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { InternalUrlRouter } from "../../internal-urls/router";
import {
	approvalDetails,
	type ApprovalRestrictions,
	denyError,
	isWithinFolder,
	type ResolvedApproval,
	resolveApproval,
	restrictedFolderReason,
} from "../../tools/approval";
import { approvalTargetKey } from "../../tools/approval-targets";
import { canonicalWritePath } from "../../tools/plan-mode-guard";
import { looksLikeSqlite } from "../../tools/sqlite-reader";

export interface DesktopTeamWorkerOptions {
	readOnly: boolean;
}

export interface DesktopTeamApprovalRequest {
	toolCallId: string;
	toolName: string;
	risk: "lead" | "human";
	reason: string;
	detail: string;
}

export interface DesktopTeamWorkerApproval extends DesktopTeamWorkerOptions {
	requestDesktopTeamApproval(request: DesktopTeamApprovalRequest, signal?: AbortSignal): Promise<"approve" | "deny">;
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
const LEAD_TEAM_TOOLS = [
	...SHARED_TEAM_TOOLS,
	...DELEGATION_TEAM_TOOLS,
	"team_finish",
	"team_list_approvals",
	"team_resolve_approval",
] as const;

export function desktopTeamWorkerToolNames(readOnly: boolean): readonly string[] {
	return readOnly ? READ_TOOLS : WORKER_TOOLS;
}

export function desktopTeamHostToolNames(role: "lead" | "worker"): readonly string[] {
	return role === "lead" ? LEAD_TEAM_TOOLS : WORKER_TEAM_TOOLS;
}

export interface DesktopTeamMutationTargets {
	paths: readonly string[];
	operation: "create-or-update" | "delete-or-move" | "unknown";
}

export interface DesktopTeamBashTarget {
	command: string;
	cwd: string;
	prefix?: string;
}

export type DesktopTeamToolOrigin = "builtin" | "rpc-host";

type ApprovalTool = AgentTool & {
	desktopTeamMutationTargets?(
		args: unknown,
		signal?: AbortSignal,
	): DesktopTeamMutationTargets | Promise<DesktopTeamMutationTargets>;
	desktopTeamBashTarget?(args: unknown): DesktopTeamBashTarget | undefined;
};

export function isDesktopTeamTool(
	name: string,
	origin: DesktopTeamToolOrigin | undefined,
	role: "lead" | "worker",
	readOnly: boolean,
): boolean {
	if (origin === "rpc-host") return desktopTeamHostToolNames(role).includes(name);
	return origin === "builtin" && desktopTeamWorkerToolNames(role === "lead" || readOnly).includes(name);
}

export function isDesktopTeamVirtualTarget(target: string): boolean {
	const spelling = target.trim().replace(/^[@:]/, "");
	if (process.platform === "win32" && /^[a-z]:[/\\]/i.test(spelling)) return false;
	const router = InternalUrlRouter.instance();
	return router.canHandle(router.normalize(spelling)) || /^[a-z][a-z0-9+.-]*:\//iu.test(spelling);
}

interface BoundPath {
	absolute: string;
	canonical: string;
}

interface BoundFile extends BoundPath {
	kind: "ordinary" | "special";
}

type MutationBinding = {
	operation: DesktopTeamMutationTargets["operation"];
	files: readonly BoundFile[];
};

interface BashBinding extends BoundPath {
	line: string;
}

const activeExecution = new AsyncLocalStorage<DesktopTeamDecision>();

export function withDesktopTeamExecution<T>(decision: DesktopTeamDecision, run: () => T): T {
	return activeExecution.run(decision, run);
}

export function getDesktopTeamMutation(): MutationBinding | undefined {
	return activeExecution.getStore()?.mutation;
}

function pathKey(absolute: string): string {
	const normalized = path.normalize(absolute);
	return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/** Native Edit can recover a missing target by hash or suffix. Never let that recovery write a different file. */
export async function assertDesktopTeamMutationTarget(
	binding: MutationBinding,
	absolute: string,
	operation: "create-or-update" | "delete-or-move" | "unknown",
	signal?: AbortSignal,
): Promise<void> {
	const expected = binding.files.find(file => pathKey(file.absolute) === pathKey(absolute));
	if (!expected || (binding.operation !== "delete-or-move" && operation !== binding.operation)) {
		throw new Error("The native write target differs from the authorized Team call; submit a new tool call");
	}
	const actual = await boundFile(path.normalize(absolute));
	signal?.throwIfAborted();
	if (
		actual === undefined ||
		pathKey(actual.canonical) !== pathKey(expected.canonical) ||
		actual.kind !== expected.kind
	) {
		throw new Error("The write path changed after Team approval; submit a new tool call");
	}
}

export function getDesktopTeamBashBinding(): BashBinding | undefined {
	return activeExecution.getStore()?.bash;
}

export async function assertDesktopTeamBashTarget(
	binding: BashBinding,
	cwd: string,
	line: string,
	signal?: AbortSignal,
): Promise<void> {
	if (
		pathKey(cwd) !== pathKey(binding.absolute) ||
		line !== binding.line ||
		pathKey(await fs.realpath(cwd)) !== pathKey(binding.canonical)
	) {
		throw new Error("The Bash invocation changed after Team approval; submit a new tool call");
	}
	signal?.throwIfAborted();
}

function sensitivePath(absolute: string): boolean {
	return absolute
		.toLowerCase()
		.split(path.sep)
		.some(part => part === ".git" || part === ".omp" || part === ".env" || part.startsWith(".env."));
}

function trustworthyLocalTarget(target: string): boolean {
	return target.trim() !== "" && !target.includes("\0") && path.isAbsolute(target);
}

async function boundFile(absolute: string): Promise<BoundFile | undefined> {
	const canonical = await canonicalWritePath(absolute);
	if (canonical === undefined) return undefined;
	let kind: BoundFile["kind"] = "ordinary";
	try {
		const stat = await fs.stat(absolute);
		if (!stat.isFile() || stat.nlink > 1) {
			kind = "special";
		} else {
			const handle = await fs.open(canonical, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
			try {
				const header = Buffer.allocUnsafe(16);
				const { bytesRead } = await handle.read(header, 0, header.length, 0);
				if (bytesRead === header.length && looksLikeSqlite(header)) kind = "special";
			} finally {
				await handle.close();
			}
		}
	} catch (error) {
		if (!isEnoent(error)) kind = "special";
	}
	return { absolute, canonical, kind };
}

function restrictActualPaths(
	toolName: string,
	paths: readonly BoundPath[],
	restrictions: ApprovalRestrictions | undefined,
): string | undefined {
	return restrictedFolderReason(
		{ name: toolName, approvalCacheTargets: () => paths.map(file => file.canonical) },
		undefined,
		restrictions,
	);
}

export interface DesktopTeamDecision {
	risk: "auto" | "lead" | "human";
	reason: string;
	detail: string;
	/** Changes to a tool's checked path/operation invalidate a previous answer. */
	targetKey: string;
	mutation?: MutationBinding;
	bash?: BashBinding;
}

const auto: DesktopTeamDecision = { risk: "auto", reason: "", detail: "", targetKey: "" };

export async function classifyDesktopTeamCall(input: {
	tool: AgentTool;
	origin: DesktopTeamToolOrigin | undefined;
	args: unknown;
	approvalArgs: unknown;
	normal: ResolvedApproval;
	userPolicies: Record<string, unknown>;
	restrictions: ApprovalRestrictions | undefined;
	providerSafety: readonly string[];
	checkout: string;
	signal?: AbortSignal;
}): Promise<DesktopTeamDecision> {
	const { args, approvalArgs, normal, userPolicies, restrictions, checkout, providerSafety, signal } = input;
	const tool = input.tool as ApprovalTool;
	const strict = resolveApproval(tool, approvalArgs, "write", userPolicies, undefined, restrictions);
	if (strict.policy === "deny") throw denyError(strict, tool.name);
	let forcedReason =
		normal.policy === "prompt" ? (normal.reason ?? "Native approval policy requires confirmation") : undefined;
	if (strict.override || (strict.policy === "prompt" && strict.source !== "mode")) {
		forcedReason ??= strict.reason ?? "Native safety policy requires confirmation";
	}
	// A tool-level allow must not hide the operator's explicit prompt override.
	const configured = resolveApproval(
		{ name: tool.name, approval: { tier: normal.tier, policyKey: normal.policyKey } },
		approvalArgs,
		"yolo",
		userPolicies,
	);
	if (configured.policy === "prompt") forcedReason ??= "User tool policy requires confirmation";
	if (providerSafety.length > 0) forcedReason ??= "The model provider requires a safety check";
	const safety = providerSafety.length > 0 ? ["Provider safety checks:", ...providerSafety] : [];

	if (tool.name === "bash") {
		const command = tool.desktopTeamBashTarget?.(args);
		if (
			!command ||
			!trustworthyLocalTarget(command.cwd) ||
			!command.command.trim() ||
			command.command.includes("\0")
		) {
			throw new Error("Cannot approve a Team command without a complete command and absolute working directory");
		}
		const line = command.prefix ? `${command.prefix} ${command.command}` : command.command;
		const nativeArgs = approvalArgs as Record<string, unknown>;
		const effective =
			line === nativeArgs.command
				? strict
				: resolveApproval(
						tool,
						{ ...nativeArgs, command: line, cwd: command.cwd },
						"write",
						userPolicies,
						undefined,
						restrictions,
					);
		if (effective.policy === "deny") throw denyError(effective, tool.name);
		if (effective.override || (effective.policy === "prompt" && effective.source !== "mode")) {
			forcedReason ??= effective.reason ?? "Native safety policy requires confirmation";
		}
		if (Buffer.byteLength(line, "utf8") > 8192) throw new Error("Team command exceeds the 8 KiB approval limit");
		const absolute = path.normalize(command.cwd);
		const canonical = await fs.realpath(absolute);
		const root = await fs.realpath(checkout);
		if (!(await fs.stat(canonical)).isDirectory())
			throw new Error("The Team command working directory is not a directory");
		forcedReason ??= restrictActualPaths(tool.name, [{ absolute, canonical }], restrictions);
		const key = approvalTargetKey(checkout, absolute);
		const inCheckout = key === pathKey(canonical) && isWithinFolder(pathKey(root), key);
		const preauthorized =
			!command.prefix &&
			strict.policy === "allow" &&
			strict.source === "tool" &&
			strict.tier === "write" &&
			effective.policy === "allow" &&
			effective.source === "tool" &&
			effective.tier === "write";
		return {
			risk: !forcedReason && preauthorized && inCheckout ? "lead" : "human",
			reason:
				forcedReason ??
				(!inCheckout
					? "Command working directory is outside the checkout"
					: preauthorized
						? "Command matches an explicit Bash allow rule"
						: "Command is not explicitly authorized by a Bash allow rule"),
			detail: [`Command: ${line}`, `Working directory: ${canonical}`, ...safety].join("\n"),
			targetKey: JSON.stringify([absolute, canonical, line]),
			bash: { absolute, canonical, line },
		};
	}

	if (tool.name === "edit" || tool.name === "write") {
		const targets = await tool.desktopTeamMutationTargets?.(args, signal);
		if (!targets || targets.paths.length === 0)
			throw new Error("Cannot determine every file target for this Team call");
		if (targets.paths.some(isDesktopTeamVirtualTarget)) throw new Error("Team Workers cannot modify virtual targets");
		if (!targets.paths.every(trustworthyLocalTarget))
			throw new Error("Cannot determine every file target for this Team call");
		const root = pathKey(await fs.realpath(checkout));
		const files: BoundFile[] = [];
		for (const target of targets.paths) {
			const entry = await boundFile(path.normalize(target));
			if (!entry) throw new Error("Cannot determine the final path for every Team file target");
			files.push(entry);
		}
		forcedReason ??= restrictActualPaths(tool.name, files, restrictions);
		if (targets.operation !== "create-or-update")
			forcedReason ??=
				targets.operation === "delete-or-move"
					? "File deletion or movement requires confirmation"
					: "Structured or non-ordinary file mutation requires confirmation";
		for (const file of files) {
			const canonical = pathKey(file.canonical);
			if (approvalTargetKey(checkout, file.absolute) !== canonical || !isWithinFolder(root, canonical)) {
				forcedReason ??= "File target is outside the checkout or does not normalize consistently";
			}
			if (file.kind !== "ordinary" || sensitivePath(file.absolute) || sensitivePath(file.canonical)) {
				forcedReason ??= "Sensitive or non-ordinary file target requires confirmation";
			}
		}
		const operation = targets.operation;
		return {
			risk: forcedReason ? "human" : "auto",
			reason: forcedReason ?? "",
			detail: [
				`Operation: ${operation === "create-or-update" ? "create or update" : operation === "delete-or-move" ? "delete or move" : "structured file mutation"}`,
				...files.map(file =>
					file.absolute === file.canonical
						? `File: ${file.canonical}`
						: `File: ${file.canonical} (via ${file.absolute})`,
				),
				...safety,
			].join("\n"),
			targetKey: JSON.stringify([operation, files]),
			mutation: { operation, files },
		};
	}

	if (forcedReason || (strict.tier === "exec" && input.origin !== "rpc-host")) {
		const cacheTargets = tool.approvalCacheTargets?.(approvalArgs);
		const details = [...approvalDetails(tool, approvalArgs), ...(cacheTargets ?? [])];
		if (strict.tier === "exec" && input.origin !== "rpc-host" && details.length === 0) {
			throw new Error("The Team call has no verifiable execution target");
		}
		forcedReason ??= "Non-ordinary tool execution requires confirmation";
		return {
			risk: "human",
			reason: forcedReason,
			detail: [tool.name, ...details, ...safety].join("\n"),
			targetKey: JSON.stringify(details),
		};
	}
	return auto;
}
