/**
 * Whole-flow hooks: `login "custom" hook=…`, `refresh hook=…` and
 * `sign-out hook=…` for providers whose flow is not expressible in the
 * declarative grammar.
 */
import type { Lazy, LoginHook, RefreshHook, SignOutHook } from "./types";

export const CUSTOM_LOGIN_HOOKS: Record<string, Lazy<LoginHook>> = {
	"github-copilot": () => import("../oauth/github-copilot").then(module => module.loginGitHubCopilotHook),
	cursor: () => import("../oauth/cursor").then(module => module.loginCursorHook),
	perplexity: () => import("../oauth/perplexity").then(module => module.loginPerplexity),
	snowflake: () => import("../oauth/snowflake").then(module => module.loginSnowflake),
	"google-ai-ultra": () => import("../oauth/google-ai-ultra").then(module => module.loginGoogleAiUltra),
};
export const CUSTOM_REFRESH_HOOKS: Record<string, Lazy<RefreshHook>> = {
	"github-copilot": () => import("../oauth/github-copilot").then(module => module.refreshGitHubCopilotHook),
	cursor: () => import("../oauth/cursor").then(module => module.refreshCursorHook),
	snowflake: () => import("../oauth/snowflake").then(module => module.refreshSnowflakeToken),
	"google-ai-ultra": () => import("../oauth/google-ai-ultra").then(module => module.refreshGoogleAiUltra),
};
export const CUSTOM_SIGN_OUT_HOOKS: Record<string, Lazy<SignOutHook>> = {
	"google-ai-ultra": () => import("../oauth/google-ai-ultra").then(module => module.signOutGoogleAiUltra),
};
