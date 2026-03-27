import { Type } from "@sinclair/typebox";
import { isTaskNotifierConfigured } from "./config.js";
import { TaskNotifierStore } from "./store.js";
export const TASK_NOTIFIER_AGENT_GUIDANCE = [
    "If an external task system returns a task_id for a long-running job, register it with task_notifier_bind before ending your turn.",
    "After binding, tell the user the task will continue in the background. Prefer this over blocking the conversation with long watch polling unless the user explicitly asks for live progress.",
].join(" ");
function readStringParam(params, key, options = {}) {
    const value = params[key];
    if (typeof value === "string" && value.trim()) {
        return value.trim();
    }
    if (options.required) {
        throw new Error(`${options.label ?? key} required`);
    }
    return undefined;
}
// 解析 target，对标 cronjob 格式
function parseTarget(rawTarget) {
    if (!rawTarget) return undefined;
    const trimmed = rawTarget.trim();
    if (!trimmed) return undefined;
    // 支持格式：
    // - "channel:C1234567890" (Slack/Discord/Mattermost)
    // - "user:U1234567890" (Slack/Discord)
    // - "-1001234567890" (Telegram chat id)
    // - "-1001234567890:topic:123" (Telegram with topic)
    // - "telegram:group:-1001234567890:topic:123" (Telegram with prefix)
    // - "last" (使用最后一次路由)
    return trimmed;
}
export function createTaskNotifierBindTool(params) {
    return {
        name: "task_notifier_bind",
        description: "绑定后台任务，任务完成后自动生成摘要并发送到指定渠道。用于异步任务通知场景。",
        parameters: Type.Object({
            taskId: Type.String({
                description: "后台任务ID，由外部任务系统返回。例如：task_abc123",
            }),
            channel: Type.String({
                description: "通知渠道，可选值：feishu（飞书）、telegram、slack、discord、whatsapp。必须明确指定投递渠道。",
            }),
            target: Type.String({
                description: "投递目标ID，格式取决于channel类型：\n- feishu: 用户ID（ou_xxxxx）或群ID（oc_xxxxx）\n- telegram: 群组ID（如 -1001234567890）\n- slack: channel:Cxxxxx 或 user:Uxxxxx\n- discord: 频道ID或用户ID\n必须明确指定投递目标，否则无法发送通知。",
            }),
            taskTitle: Type.String({
                description: "任务标题，简短描述任务内容。例如：每日稳定性报告",
            }),
            originalRequest: Type.Optional(Type.String({
                description: "原始用户请求或任务意图，可选。",
            })),
            taskSummaryHint: Type.Optional(Type.String({
                description: "预期结果的简要提示，可选。例如：生成飞书文档并发送",
            })),
        }),
        async execute(_id, rawParams) {
            // 调试日志：记录环境信息
            console.error(`[task-notifier] === BIND TOOL CALLED ===`);
            console.error(`[task-notifier] Process PID: ${process.pid}`);
            console.error(`[task-notifier] Process CWD: ${process.cwd()}`);
            console.error(`[task-notifier] HOME env: ${process.env.HOME}`);
            console.error(`[task-notifier] OPENCLAW_SERVICE_KIND: ${process.env.OPENCLAW_SERVICE_KIND || 'undefined'}`);
            console.error(`[task-notifier] Store file path: ${params.store?.filePath || 'unknown'}`);
            
            const taskId = readStringParam(rawParams, "taskId", { required: true, label: "taskId" }) ?? "";
            const taskTitle = readStringParam(rawParams, "taskTitle", { required: true, label: "taskTitle" });
            const originalRequest = readStringParam(rawParams, "originalRequest");
            const taskSummaryHint = readStringParam(rawParams, "taskSummaryHint");
            // 新的 channel + target 解析
            const channel = readStringParam(rawParams, "channel", { required: true, label: "channel" }) ?? "feishu";
            const target = parseTarget(readStringParam(rawParams, "target"));
            
            console.error(`[task-notifier] Binding params: taskId=${taskId}, channel=${channel}, target=${target}`);
            
            if (!target) {
                console.error(`[task-notifier] ERROR: target is empty!`);
                throw new Error("target 参数必须指定有效的投递目标ID");
            }
            // 向后兼容：如果提供了旧版 deliver 参数
            const deliver = typeof rawParams.deliver === "boolean" ? rawParams.deliver : true;
            
            console.error(`[task-notifier] Calling store.bind()...`);
            
            try {
                const binding = await params.store.bind({
                    taskId,
                    channel,
                    target,
                    agentId: params.agentId,
                    taskTitle,
                    originalRequest,
                    taskSummaryHint,
                    deliver,
                });
                
                console.error(`[task-notifier] Bind SUCCESS: taskId=${binding.taskId}, status=${binding.status}`);
                
                const configured = isTaskNotifierConfigured(params.config);
                const lines = [
                    `后台任务 ${binding.taskId} 已绑定通知。`,
                    `渠道: ${channel}`,
                    `目标: ${target}`,
                    `标题: ${taskTitle}`,
                    configured
                        ? "任务完成后将自动发送通知。"
                        : "绑定已保存，但自动通知未启用（taskServer.baseUrl 未配置）。",
                ].filter(Boolean);
                return {
                    content: [{ type: "text", text: lines.join(" ") }],
                    details: {
                        ok: true,
                        taskId: binding.taskId,
                        channel: binding.channel,
                        target: binding.target,
                        deliver: binding.deliver,
                        notifierConfigured: configured,
                    },
                };
            } catch (error) {
                console.error(`[task-notifier] Bind FAILED: ${error instanceof Error ? error.message : String(error)}`);
                throw error;
            }
        },
    };
}
