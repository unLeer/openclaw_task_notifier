import { Agent, fetch } from "undici";
function isRecord(value) {
    return typeof value === "object" && value !== null;
}
function summarizeErrorBody(body) {
    if (!isRecord(body)) {
        return undefined;
    }
    const message = typeof body.message === "string" ? body.message.trim() : "";
    const code = typeof body.error_code === "string" ? body.error_code.trim() : "";
    const parts = [code, message].filter(Boolean);
    return parts.length > 0 ? parts.join(": ") : undefined;
}
function extractTask(body) {
    // 本地 Task System 返回 {task: {...}} 格式
    if (isRecord(body) && isRecord(body.task)) {
        return body.task;
    }
    // 兼容原有格式 {tasks: [task]}
    if (isRecord(body) && Array.isArray(body.tasks) && body.tasks.length > 0) {
        const first = body.tasks[0];
        if (!isRecord(first)) {
            throw new Error("task info response contains an invalid task payload");
        }
        return first;
    }
    throw new Error("task info response missing task data");
}
function buildTaskUrl(template, baseUrl, taskId) {
    // 替换模板中的变量
    return template
        .replace(/\{baseUrl\}/g, baseUrl.replace(/\/$/, ""))
        .replace(/\{taskId\}/g, taskId);
}
export class TaskServerClient {
    config;
    insecureDispatcher;
    constructor(config) {
        this.config = config;
        this.insecureDispatcher = config.taskServer.insecure
            ? new Agent({ connect: { rejectUnauthorized: false } })
            : null;
    }
    async fetchTask(taskId) {
        const baseUrl = this.config.taskServer.baseUrl?.trim();
        if (!baseUrl) {
            throw new Error("task notifier is not configured: taskServer.baseUrl missing");
        }
        // 使用可配置的 URL 模板
        const urlTemplate = this.config.taskServer.taskDetailUrlTemplate ?? "{baseUrl}/api/tasks/{taskId}/detail";
        const url = buildTaskUrl(urlTemplate, baseUrl, taskId);
        const response = await fetch(url, {
            method: "GET",
            headers: {
                Accept: "application/json",
                ...(this.config.taskServer.token
                    ? { Authorization: `Bearer ${this.config.taskServer.token}` }
                    : {}),
            },
            signal: AbortSignal.timeout(this.config.taskServer.requestTimeoutMs),
            ...(this.insecureDispatcher ? { dispatcher: this.insecureDispatcher } : {}),
        });
        let parsedBody = null;
        try {
            parsedBody = await response.json();
        }
        catch {
            parsedBody = null;
        }
        if (!response.ok) {
            const detail = summarizeErrorBody(parsedBody);
            throw new Error(detail
                ? `task info request failed (${response.status}): ${detail}`
                : `task info request failed (${response.status})`);
        }
        return {
            httpStatus: response.status,
            task: extractTask(parsedBody),
        };
    }
}
