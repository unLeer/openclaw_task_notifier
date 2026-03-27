const URL_PATTERN = /https?:\/\/[^\s)\]>"']+/gi;
const GENERIC_PROGRESS_PATTERNS = [
    /still running/i,
    /heartbeat/i,
    /progress update/i,
    /处理中/u,
    /执行中/u,
    /继续执行/u,
];
function trimText(value) {
    if (typeof value !== "string") {
        return undefined;
    }
    const normalized = value.replace(/\s+/g, " ").trim();
    return normalized.length > 0 ? normalized : undefined;
}
function shortText(value, limit) {
    if (!value) {
        return undefined;
    }
    return value.length <= limit ? value : `${value.slice(0, Math.max(0, limit - 3))}...`;
}
function isGenericProgress(text) {
    if (!text) {
        return true;
    }
    return GENERIC_PROGRESS_PATTERNS.some((pattern) => pattern.test(text));
}
function collectContextSummary(task) {
    const items = Array.isArray(task.context) ? task.context : [];
    for (let index = items.length - 1; index >= 0; index -= 1) {
        const text = trimText(items[index]?.content);
        if (text && !isGenericProgress(text)) {
            return shortText(text, 280);
        }
    }
    return undefined;
}
function collectExecutionSummary(task) {
    const execution = task.execution;
    if (!execution) {
        return undefined;
    }
    const candidates = [execution.result, execution.message, execution.last_error]
        .map((value) => trimText(value))
        .filter((value) => Boolean(value));
    for (const candidate of candidates) {
        if (!isGenericProgress(candidate)) {
            return shortText(candidate, 280);
        }
    }
    return undefined;
}
function collectLinks(task) {
    const sources = [
        task.task_prompt,
        task.error,
        task.execution?.result,
        task.execution?.message,
        task.execution?.last_error,
        ...(Array.isArray(task.context) ? task.context.map((entry) => entry?.content) : []),
    ];
    const seen = new Set();
    for (const source of sources) {
        const text = trimText(source);
        if (!text) {
            continue;
        }
        const matches = text.match(URL_PATTERN) ?? [];
        for (const match of matches) {
            if (!seen.has(match)) {
                seen.add(match);
            }
            if (seen.size >= 4) {
                return Array.from(seen);
            }
        }
    }
    return Array.from(seen);
}
function collectArtifacts(task) {
    const artifacts = [];
    const workspace = trimText(task.execution?.workspace);
    if (workspace) {
        artifacts.push(`workspace: ${shortText(workspace, 120)}`);
    }
    const rawArtifacts = task.execution?.artifacts;
    if (Array.isArray(rawArtifacts) && rawArtifacts.length > 0) {
        const summarized = rawArtifacts
            .map((entry) => trimText(typeof entry === "string" ? entry : JSON.stringify(entry)))
            .filter((entry) => Boolean(entry))
            .slice(0, 3)
            .map((entry) => shortText(entry, 120) ?? entry);
        if (summarized.length > 0) {
            artifacts.push(`artifacts: ${summarized.join("; ")}`);
        }
    }
    return artifacts.slice(0, 4);
}
export function normalizeTaskServerStatus(value) {
    const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
    switch (normalized) {
        case "pending":
        case "process":
        case "complete":
        case "failed":
            return normalized;
        // 本地 Task System 状态映射
        case "running":
            return "process";
        case "finished":
            return "complete";
        default:
            return undefined;
    }
}
export function buildTaskNotificationMessage(params) {
    const status = normalizeTaskServerStatus(params.task.status) ?? params.binding.terminalStatus ?? "complete";
    const isFailure = status === "failed";
    const summary = collectExecutionSummary(params.task) ??
        collectContextSummary(params.task) ??
        shortText(params.binding.taskSummaryHint, 280) ??
        shortText(trimText(params.task.task_prompt), 220);
    const artifacts = collectArtifacts(params.task);
    const links = collectLinks(params.task);
    const sandboxSessionId = trimText(params.task.sandbox?.session_id) ?? trimText(params.task.sandbox_session_id);
    const error = shortText(trimText(params.task.error) ?? trimText(params.task.execution?.last_error), 220);
    const payload = {
        task_id: params.binding.taskId,
        final_status: status,
        ...(params.binding.taskTitle ? { title: params.binding.taskTitle } : {}),
        ...(params.binding.originalRequest
            ? { original_request: shortText(params.binding.originalRequest, 220) }
            : {}),
        ...(summary ? { summary } : {}),
        ...(artifacts.length > 0 ? { artifacts } : {}),
        ...(links.length > 0 ? { links } : {}),
        ...(sandboxSessionId ? { sandbox_session_id: sandboxSessionId } : {}),
        ...(error && isFailure ? { error } : {}),
    };
    return [
        isFailure
            ? "A background task failed. Process the failure update now."
            : "A background task finished. Process the completion update now.",
        "",
        "BACKGROUND_TASK_UPDATE",
        JSON.stringify(payload, null, 2),
        "",
        "Reply in the original thread with a concise user-facing update. Include outputs, risks, and next steps when relevant.",
    ].join("\n");
}
export function buildFallbackTaskNotificationMessage(params) {
    const status = params.binding.terminalStatus ?? "complete";
    const isFailure = status === "failed";
    const summary = shortText(params.binding.taskSummaryHint, 280) ??
        shortText(params.binding.originalRequest, 220) ??
        (isFailure
            ? "The background task reached a failed terminal state, but fresh task details could not be fetched."
            : "The background task reached a complete terminal state, but fresh task details could not be fetched.");
    const payload = {
        task_id: params.binding.taskId,
        final_status: status,
        ...(params.binding.taskTitle ? { title: params.binding.taskTitle } : {}),
        ...(params.binding.originalRequest
            ? { original_request: shortText(params.binding.originalRequest, 220) }
            : {}),
        summary,
        detail_source: "cached_binding",
    };
    return [
        isFailure
            ? "A background task failed. Process the failure update now."
            : "A background task finished. Process the completion update now.",
        "",
        "BACKGROUND_TASK_UPDATE",
        JSON.stringify(payload, null, 2),
        "",
        "Reply in the original thread with a concise user-facing update. Mention that the task reached a terminal state even if detailed artifacts are unavailable.",
    ].join("\n");
}
