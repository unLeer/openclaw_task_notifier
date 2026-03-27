const DEFAULT_POLL_INTERVAL_MS = 30_000;
const DEFAULT_MAX_BINDINGS_PER_POLL = 10;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_CONTEXT_LIMIT = 8;
const DEFAULT_SYSTEM_PROMPT_PATH = "~/.openclaw/task-notifier/prompt.md";
const DEFAULT_TASK_DETAIL_URL_TEMPLATE = "{baseUrl}/api/tasks/{taskId}/detail";
function readPositiveNumber(value, fallback) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
        return Math.trunc(value);
    }
    return fallback;
}
function readBoolean(value, fallback) {
    if (typeof value === "boolean") {
        return value;
    }
    return fallback;
}
function readString(value, fallback) {
    if (typeof value !== "string") {
        return fallback;
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : fallback;
}
function readEnvBoolean(name) {
    const raw = process.env[name]?.trim().toLowerCase();
    if (!raw) {
        return undefined;
    }
    if (["1", "true", "yes", "on"].includes(raw)) {
        return true;
    }
    if (["0", "false", "no", "off"].includes(raw)) {
        return false;
    }
    return undefined;
}
export function resolveTaskNotifierConfig(rawConfig) {
    const root = typeof rawConfig === "object" && rawConfig !== null ? rawConfig : {};
    const config = root;
    const taskServerRoot = typeof config.taskServer === "object" && config.taskServer !== null
        ? config.taskServer
        : {};
    const timeoutSeconds = Number.parseInt(process.env.ARCH_AGENT_TASK_TIMEOUT ?? "", 10);
    const envTimeoutMs = Number.isFinite(timeoutSeconds) && timeoutSeconds > 0 ? timeoutSeconds * 1000 : undefined;
    return {
        pollIntervalMs: readPositiveNumber(config.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS),
        maxBindingsPerPoll: readPositiveNumber(config.maxBindingsPerPoll, DEFAULT_MAX_BINDINGS_PER_POLL),
        deliverByDefault: readBoolean(config.deliverByDefault, true),
        systemPromptPath: readString(config.systemPromptPath, DEFAULT_SYSTEM_PROMPT_PATH),
        taskServer: {
            baseUrl: readString(taskServerRoot.baseUrl) ?? readString(process.env.ARCH_AGENT_TASK_BASE_URL),
            token: readString(taskServerRoot.token) ?? readString(process.env.ARCH_AGENT_TASK_TOKEN),
            requestTimeoutMs: readPositiveNumber(taskServerRoot.requestTimeoutMs, envTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS),
            contextLimit: readPositiveNumber(taskServerRoot.contextLimit, DEFAULT_CONTEXT_LIMIT),
            insecure: readBoolean(taskServerRoot.insecure, readEnvBoolean("ARCH_AGENT_TASK_INSECURE") ?? false),
            // 新增配置项
            taskDetailUrlTemplate: readString(taskServerRoot.taskDetailUrlTemplate, DEFAULT_TASK_DETAIL_URL_TEMPLATE),
        },
    };
}
export function isTaskNotifierConfigured(config) {
    return typeof config.taskServer.baseUrl === "string" && config.taskServer.baseUrl.length > 0;
}
