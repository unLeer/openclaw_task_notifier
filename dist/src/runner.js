import { TaskNotifierStore } from "./store.js";
export class TaskNotifierRunner {
    store;
    fetcher;
    sender;
    logger;
    config;
    running = false;
    constructor(params) {
        this.store = params.store;
        this.fetcher = params.fetcher;
        this.sender = params.sender;
        this.logger = params.logger;
        this.config = params.config;
    }
    async pollOnce() {
        if (this.running) {
            return;
        }
        this.running = true;
        try {
            // 每次轮询时清理48小时以上的已通知任务
            await this.store.cleanupNotifiedBindings(48);
            const bindings = await this.store.listPending(this.config.maxBindingsPerPoll);
            for (const binding of bindings) {
                await this.processBinding(binding);
            }
        }
        finally {
            this.running = false;
        }
    }
    async notifyTaskComplete(params) {
        const idempotencyKey = `task-notifier:${params.binding.taskId}:${params.taskStatus}`;
        try {
            await this.sender.send({
                binding: params.binding,
                taskInfo: params.taskInfo,
                idempotencyKey,
            });
            await this.store.markNotified(params.binding.taskId, params.taskStatus);
        }
        catch (error) {
            const errorText = error instanceof Error ? error.message : String(error);
            await this.store.markNotificationFailure(params.binding.taskId, errorText);
            this.logger.warn(`task-notifier: notify failed for ${params.binding.taskId}: ${errorText}`);
        }
    }
    shouldUseCachedTerminalFallback(binding) {
        return ((binding.status === "complete_pending_notify" || binding.status === "failed_pending_notify") &&
            (binding.terminalStatus === "complete" || binding.terminalStatus === "failed"));
    }
    async processBinding(binding) {
        let taskInfo;
        try {
            taskInfo = await this.fetcher.fetchTask(binding.taskId);
        }
        catch (error) {
            this.logger.warn(`task-notifier: fetch failed for ${binding.taskId}: ${String(error)}`);
            // 如果无法获取任务且已经有缓存的终端状态，尝试使用缓存状态
            if (this.shouldUseCachedTerminalFallback(binding)) {
                // 创建一个模拟的 taskInfo
                const mockTaskInfo = {
                    task: {
                        id: binding.taskId,
                        status: binding.terminalStatus === "complete" ? "finished" : "failed",
                        prompt: binding.originalRequest || "Unknown task",
                        workspace_dir: null,
                        created_at: new Date(binding.createdAt).toISOString(),
                        started_at: null,
                        finished_at: new Date().toISOString(),
                        error: binding.lastError || null,
                    },
                };
                await this.notifyTaskComplete({
                    binding,
                    taskStatus: binding.terminalStatus,
                    taskInfo: mockTaskInfo,
                });
            }
            return;
        }
        // 将本地 task 状态映射为 notifier 状态
        const taskStatus = this.normalizeTaskStatus(taskInfo.task.status);
        await this.store.updateObservedStatus(binding.taskId, taskStatus);
        if (taskStatus !== "complete" && taskStatus !== "failed") {
            return;
        }
        await this.notifyTaskComplete({
            binding,
            taskStatus,
            taskInfo,
        });
    }
    // 将 task server 的状态映射为 notifier 状态
    normalizeTaskStatus(status) {
        const normalized = typeof status === "string" ? status.trim().toLowerCase() : "";
        switch (normalized) {
            case "pending":
                return "pending";
            case "running":
                return "process";
            case "finished":
                return "complete";
            case "failed":
                return "failed";
            default:
                return undefined;
        }
    }
}
