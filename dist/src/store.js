import Database from "better-sqlite3";
import path from "node:path";
import { mkdirSync } from "node:fs";
const STORE_VERSION = 3; // SQLite版本
function normalizeString(value) {
    if (typeof value !== "string") {
        return undefined;
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}
function normalizeStatus(value) {
    switch (value) {
        case "running":
        case "complete_pending_notify":
        case "failed_pending_notify":
        case "notified":
            return value;
        default:
            return "submitted";
    }
}
function normalizeObservedTaskStatus(value) {
    switch (value) {
        case "pending":
        case "process":
        case "complete":
        case "failed":
            return value;
        default:
            return undefined;
    }
}
function normalizeTerminalStatus(value) {
    const normalized = normalizeObservedTaskStatus(value);
    return normalized === "complete" || normalized === "failed" ? normalized : undefined;
}
function rowToBinding(row) {
    return {
        taskId: row.task_id,
        channel: row.channel,
        target: row.target,
        sessionKey: row.session_key,
        agentId: row.agent_id,
        taskTitle: row.task_title,
        originalRequest: row.original_request,
        taskSummaryHint: row.task_summary_hint,
        deliver: row.deliver === 1,
        status: row.status,
        lastObservedTaskStatus: row.last_observed_task_status,
        terminalStatus: row.terminal_status,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        completionSeenAt: row.completion_seen_at,
        notificationAttemptedAt: row.notification_attempted_at,
        notificationSentAt: row.notification_sent_at,
        notifyAttempts: row.notify_attempts,
        lastError: row.last_error,
    };
}
export class TaskNotifierStore {
    dbPath;
    db = null;
    constructor(dbPath) {
        this.dbPath = dbPath;
    }
    // 兼容旧接口，SQLite 在 ensureDb 中自动加载
    async load() {
        this.ensureDb();
    }
    ensureDb() {
        if (this.db) {
            return this.db;
        }
        // 确保目录存在
        try {
            mkdirSync(path.dirname(this.dbPath), { recursive: true });
        }
        catch {
            // 目录可能已存在
        }
        this.db = new Database(this.dbPath);
        this.db.pragma("journal_mode = WAL");
        this.db.pragma("foreign_keys = ON");
        this.initSchema();
        // 迁移旧数据
        this.migrateFromJson();
        return this.db;
    }
    initSchema() {
        const db = this.db;
        // 创建bindings表
        db.exec(`
            CREATE TABLE IF NOT EXISTS bindings (
                task_id TEXT PRIMARY KEY,
                channel TEXT,
                target TEXT,
                session_key TEXT,
                agent_id TEXT,
                task_title TEXT,
                original_request TEXT,
                task_summary_hint TEXT,
                deliver INTEGER DEFAULT 1,
                status TEXT DEFAULT 'submitted',
                last_observed_task_status TEXT,
                terminal_status TEXT,
                created_at INTEGER DEFAULT (strftime('%s', 'now') * 1000),
                updated_at INTEGER DEFAULT (strftime('%s', 'now') * 1000),
                completion_seen_at INTEGER,
                notification_attempted_at INTEGER,
                notification_sent_at INTEGER,
                notify_attempts INTEGER DEFAULT 0,
                last_error TEXT
            )
        `);
        // 创建索引
        db.exec(`
            CREATE INDEX IF NOT EXISTS idx_status ON bindings(status);
            CREATE INDEX IF NOT EXISTS idx_created_at ON bindings(created_at);
            CREATE INDEX IF NOT EXISTS idx_notification_sent_at ON bindings(notification_sent_at);
        `);
        // 创建元数据表
        db.exec(`
            CREATE TABLE IF NOT EXISTS store_meta (
                key TEXT PRIMARY KEY,
                value TEXT
            )
        `);
        // 设置版本
        const stmt = db.prepare("INSERT OR REPLACE INTO store_meta (key, value) VALUES (?, ?)");
        stmt.run("version", String(STORE_VERSION));
    }
    migrateFromJson() {
        // 检查是否需要从JSON迁移
        const jsonPath = this.dbPath.replace(/\.db$/, ".json");
        try {
            const fs = require("node:fs");
            if (!fs.existsSync(jsonPath)) {
                return;
            }
            const content = fs.readFileSync(jsonPath, "utf8");
            const data = JSON.parse(content);
            if (!Array.isArray(data.bindings)) {
                return;
            }
            console.error(`[task-notifier] Migrating ${data.bindings.length} bindings from JSON to SQLite`);
            const db = this.db;
            const insert = db.prepare(`
                INSERT OR REPLACE INTO bindings (
                    task_id, channel, target, session_key, agent_id,
                    task_title, original_request, task_summary_hint, deliver, status,
                    last_observed_task_status, terminal_status, created_at, updated_at,
                    completion_seen_at, notification_attempted_at, notification_sent_at,
                    notify_attempts, last_error
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `);
            const insertMany = db.transaction((bindings) => {
                for (const b of bindings) {
                    insert.run(
                        normalizeString(b.taskId),
                        normalizeString(b.channel),
                        normalizeString(b.target),
                        normalizeString(b.sessionKey),
                        normalizeString(b.agentId),
                        normalizeString(b.taskTitle),
                        normalizeString(b.originalRequest),
                        normalizeString(b.taskSummaryHint),
                        b.deliver === false ? 0 : 1,
                        normalizeStatus(b.status),
                        normalizeObservedTaskStatus(b.lastObservedTaskStatus) ?? null,
                        normalizeTerminalStatus(b.terminalStatus) ?? null,
                        typeof b.createdAt === "number" ? b.createdAt : Date.now(),
                        typeof b.updatedAt === "number" ? b.updatedAt : Date.now(),
                        typeof b.completionSeenAt === "number" ? b.completionSeenAt : null,
                        typeof b.notificationAttemptedAt === "number" ? b.notificationAttemptedAt : null,
                        typeof b.notificationSentAt === "number" ? b.notificationSentAt : null,
                        typeof b.notifyAttempts === "number" ? b.notifyAttempts : 0,
                        normalizeString(b.lastError) ?? null
                    );
                }
            });
            insertMany(data.bindings);
            // 重命名旧文件
            fs.renameSync(jsonPath, jsonPath + ".backup");
            console.error(`[task-notifier] Migration complete, renamed ${jsonPath} to ${jsonPath}.backup`);
        }
        catch (err) {
            console.error(`[task-notifier] Migration failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    async bind(input) {
        const db = this.ensureDb();
        const now = Date.now();
        const stmt = db.prepare(`
            INSERT INTO bindings (
                task_id, channel, target, session_key, agent_id,
                task_title, original_request, task_summary_hint, deliver, status,
                last_observed_task_status, terminal_status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(task_id) DO UPDATE SET
                channel = COALESCE(bindings.channel, excluded.channel),
                target = COALESCE(bindings.target, excluded.target),
                session_key = COALESCE(bindings.session_key, excluded.session_key),
                agent_id = COALESCE(bindings.agent_id, excluded.agent_id),
                task_title = COALESCE(bindings.task_title, excluded.task_title),
                original_request = COALESCE(bindings.original_request, excluded.original_request),
                task_summary_hint = COALESCE(bindings.task_summary_hint, excluded.task_summary_hint),
                deliver = COALESCE(bindings.deliver, excluded.deliver),
                updated_at = ?
            RETURNING *
        `);
        const row = stmt.get(
            input.taskId,
            input.channel ?? null,
            input.target ?? null,
            input.sessionKey ?? null,
            input.agentId ?? null,
            input.taskTitle ?? null,
            input.originalRequest ?? null,
            input.taskSummaryHint ?? null,
            input.deliver !== false ? 1 : 0,
            "submitted",
            null,
            null,
            now,
            now,
            now
        );
        console.error(`[task-notifier] Bind SUCCESS: taskId=${input.taskId}, status=submitted`);
        return rowToBinding(row);
    }
    async listPending(limit) {
        const db = this.ensureDb();
        const stmt = db.prepare(`
            SELECT * FROM bindings 
            WHERE status != 'notified'
            ORDER BY created_at ASC
            LIMIT ?
        `);
        const rows = stmt.all(Math.max(1, limit));
        return rows.map(rowToBinding);
    }
    async updateObservedStatus(taskId, status) {
        if (!status) {
            return;
        }
        const db = this.ensureDb();
        const now = Date.now();
        // 先查询现有状态
        const existing = db.prepare("SELECT * FROM bindings WHERE task_id = ?").get(taskId);
        if (!existing) {
            return;
        }
        let nextStatus = existing.status;
        let terminalStatus = existing.terminal_status;
        let completionSeenAt = existing.completion_seen_at;
        if (status === "process") {
            nextStatus = "running";
        }
        else if (status === "complete") {
            nextStatus = "complete_pending_notify";
            terminalStatus = "complete";
            completionSeenAt = completionSeenAt ?? now;
        }
        else if (status === "failed") {
            nextStatus = "failed_pending_notify";
            terminalStatus = "failed";
            completionSeenAt = completionSeenAt ?? now;
        }
        const changed = existing.last_observed_task_status !== status ||
            existing.status !== nextStatus ||
            existing.terminal_status !== terminalStatus ||
            existing.completion_seen_at !== completionSeenAt ||
            existing.last_error != null;
        if (!changed) {
            return;
        }
        const stmt = db.prepare(`
            UPDATE bindings SET
                status = ?,
                terminal_status = ?,
                last_observed_task_status = ?,
                completion_seen_at = ?,
                updated_at = ?,
                last_error = NULL
            WHERE task_id = ?
        `);
        stmt.run(nextStatus, terminalStatus, status, completionSeenAt, now, taskId);
    }
    async markNotified(taskId, terminalStatus) {
        const db = this.ensureDb();
        const now = Date.now();
        const stmt = db.prepare(`
            UPDATE bindings SET
                status = 'notified',
                terminal_status = ?,
                notification_attempted_at = ?,
                notification_sent_at = ?,
                notify_attempts = notify_attempts + 1,
                updated_at = ?,
                last_error = NULL
            WHERE task_id = ?
        `);
        stmt.run(terminalStatus, now, now, now, taskId);
    }
    async markNotificationFailure(taskId, error) {
        const db = this.ensureDb();
        const now = Date.now();
        const stmt = db.prepare(`
            UPDATE bindings SET
                notification_attempted_at = ?,
                notify_attempts = notify_attempts + 1,
                updated_at = ?,
                last_error = ?
            WHERE task_id = ?
        `);
        stmt.run(now, now, error ?? null, taskId);
    }
    // 清理48小时以上的已通知任务
    async cleanupNotifiedBindings(maxAgeHours = 48) {
        const db = this.ensureDb();
        const maxAgeMs = maxAgeHours * 60 * 60 * 1000;
        const cutoff = Date.now() - maxAgeMs;
        const stmt = db.prepare(`
            DELETE FROM bindings
            WHERE status = 'notified'
            AND notification_sent_at < ?
        `);
        const info = stmt.run(cutoff);
        const deletedCount = info.changes;
        if (deletedCount > 0) {
            console.error(`[task-notifier] Cleaned up ${deletedCount} notified bindings older than ${maxAgeHours} hours`);
        }
        return deletedCount;
    }
}
