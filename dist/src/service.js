import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { fetch } from "undici";
import { isTaskNotifierConfigured } from "./config.js";
import { TaskNotifierRunner } from "./runner.js";
import { TaskNotifierStore } from "./store.js";
import { TaskServerClient } from "./task-server-client.js";
const execFileAsync = promisify(execFile);
// 生成 UUID（简化版）
function generateUUID() {
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
        const r = Math.random() * 16 | 0;
        const v = c === "x" ? r : (r & 0x3 | 0x8);
        return v.toString(16);
    });
}
// 生成新的 session key，格式：agent:main:task:${uuid}
function generateTaskSessionKey() {
    return `agent:main:task:${generateUUID()}`;
}
// 读取 system prompt 文件
async function loadSystemPrompt(promptPath) {
    if (!promptPath) return undefined;
    try {
        // 支持 ~ 扩展为 home 目录
        const expandedPath = promptPath.startsWith("~")
            ? path.join(process.env.HOME ?? process.env.USERPROFILE ?? "", promptPath.slice(1))
            : promptPath;
        const content = await readFile(expandedPath, "utf8");
        return content.trim();
    }
    catch {
        return undefined;
    }
}
function extractCallGateway(moduleValue) {
    if (!moduleValue || typeof moduleValue !== "object") {
        return null;
    }
    const record = moduleValue;
    if (typeof record.callGateway === "function") {
        return record.callGateway;
    }
    const defaultExport = record.default;
    if (defaultExport && typeof defaultExport === "object") {
        const defaultRecord = defaultExport;
        if (typeof defaultRecord.callGateway === "function") {
            return defaultRecord.callGateway;
        }
    }
    return null;
}
function appendUnique(target, candidate) {
    if (!target.includes(candidate)) {
        target.push(candidate);
    }
}
function resolveOpenClawCliInvocation() {
    // 优先使用环境变量
    const configuredBinary = process.env.OPENCLAW_BIN?.trim();
    if (configuredBinary) {
        return {
            command: configuredBinary,
            argsPrefix: [],
            displayCommand: configuredBinary,
        };
    }
    // 检查常见的 openclaw 安装位置
    const commonPaths = [
        "/home/openclaw/.nvm/versions/node/v24.13.0/bin/openclaw",
        `${process.env.HOME}/.nvm/versions/node/v24.13.0/bin/openclaw`,
        "/usr/local/bin/openclaw",
        "/usr/bin/openclaw",
        `${process.env.HOME}/.local/bin/openclaw`,
    ];
    for (const p of commonPaths) {
        if (p) {
            return {
                command: p,
                argsPrefix: [],
                displayCommand: p,
            };
        }
    }
    // 默认使用 PATH 中的 openclaw
    return {
        command: "openclaw",
        argsPrefix: [],
        displayCommand: "openclaw",
    };
}
function resolveCoreModuleCandidates(params) {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const candidates = [];
    const relativeCandidates = [
        "../../../dist/plugin-sdk/core.js",
        "../../../../dist/plugin-sdk/core.js",
        "../../../src/plugin-sdk/core.ts",
        "../../../../src/plugin-sdk/core.ts",
    ];
    for (const candidate of relativeCandidates) {
        appendUnique(candidates, path.resolve(currentDir, candidate));
    }
    if (params?.workspaceDir) {
        appendUnique(candidates, path.resolve(params.workspaceDir, "dist/plugin-sdk/core.js"));
        appendUnique(candidates, path.resolve(params.workspaceDir, "src/plugin-sdk/core.ts"));
    }
    const entryArg = typeof process.argv[1] === "string" ? process.argv[1].trim() : "";
    if (entryArg) {
        appendUnique(candidates, path.resolve(path.dirname(entryArg), "plugin-sdk/core.js"));
    }
    return candidates;
}
async function importCallGatewayFromKnownPaths(params) {
    const candidates = resolveCoreModuleCandidates({ workspaceDir: params?.workspaceDir });
    const failures = [];
    for (const candidate of candidates) {
        try {
            const loaded = await import(pathToFileURL(candidate).href);
            const resolved = extractCallGateway(loaded);
            if (resolved) {
                params?.logger?.info?.(`task-notifier: resolved gateway caller from ${candidate}`);
                return {
                    callGateway: resolved,
                    resolvedFrom: candidate,
                };
            }
            failures.push(`${candidate} (loaded but no callGateway export)`);
        }
        catch (error) {
            failures.push(`${candidate} (${error instanceof Error ? error.message : String(error)})`);
        }
    }
    if (failures.length > 0) {
        params?.logger?.warn?.(`task-notifier: gateway caller resolution failed; tried ${failures.join(" | ")}`);
    }
    return null;
}
let callGatewayPromise = null;
async function resolveCallGateway(params) {
    if (callGatewayPromise) {
        return await callGatewayPromise;
    }
    callGatewayPromise = (async () => {
        const resolved = await importCallGatewayFromKnownPaths({
            logger: params?.logger,
            workspaceDir: params?.workspaceDir,
        });
        if (resolved) {
            params?.logger?.warn?.(`task-notifier: using file-path fallback to resolve the gateway caller (${resolved.resolvedFrom})`);
            return resolved.callGateway;
        }
        throw new Error("task-notifier could not resolve a gateway caller");
    })();
    return await callGatewayPromise;
}
// 构建 agent turn payload（新 session）
async function buildAgentTurnPayload(params) {
    const { binding, taskInfo, config } = params;
    // 读取 system prompt
    const systemPrompt = await loadSystemPrompt(config.systemPromptPath);
    // 构建简化版消息 - 只包含必要信息，agent 需要自己获取详细上下文
    const taskSummary = {
        task_id: taskInfo.task.id,
        status: taskInfo.task.status,
        error: taskInfo.task.error,
    };
    // 构建投递描述
    const deliveryDescription = (() => {
        const channel = binding.channel || "last";
        const target = binding.target;
        if (channel === "feishu" && target) {
            return `飞书 ${target}`;
        }
        if (target) {
            return `${channel} ${target}`;
        }
        return channel;
    })();
    // 构建简洁消息内容
    const lines = [
        `任务 ${binding.taskId} 已完成，状态: ${taskInfo.task.status}`,
        `投递目标: ${deliveryDescription}`,
    ];
    if (binding.taskTitle) {
        lines.push(`任务标题: ${binding.taskTitle}`);
    }
    if (taskInfo.task.error) {
        lines.push(`错误: ${taskInfo.task.error}`);
    }
    lines.push("");
    lines.push("请读取 ~/.openclaw/workspace/TASK_SYSTEM.md 了解任务系统规范，");
    lines.push(`然后调用 GET http://localhost:3457/api/tasks/${binding.taskId}/detail 获取完整任务上下文，`);
    lines.push("生成任务总结并返回纯文本，系统会自动投递到指定 target。");
    // 添加 system prompt 作为前缀（如果配置且成功加载）
    const autoDeliveryHint = "Return your summary as plain text; it will be delivered automatically. If the task explicitly calls for messaging a specific external recipient, note who/where it should go instead of sending it yourself.";
    const messageContent = systemPrompt
        ? `${systemPrompt}\n\n${lines.join("\n")}\n\n${autoDeliveryHint}`
        : `${lines.join("\n")}\n\n${autoDeliveryHint}`;
    return {
        message: messageContent,
    };
}
// 从 agent message content 中提取纯文本
function extractTextContent(content) {
    if (!content) return null;
    if (Array.isArray(content)) {
        return content
            .filter(item => item.type === 'text')
            .map(item => item.text)
            .join('\n');
    }
    if (typeof content === 'string') {
        return content;
    }
    return null;
}

// 投递消息到指定 channel
async function deliverToChannel(params) {
    const { channel, target, message, logger, workspaceDir, gatewayToken } = params;
    
    // 使用 openclaw message send 命令投递
    const cliInvocation = resolveOpenClawCliInvocation();
    
    try {
        await execFileAsync(cliInvocation.command, [
            "message",
            "send",
            "--channel", channel,
            "--target", target,
            "--message", message,
            "--json",
        ], {
            cwd: workspaceDir ?? process.cwd(),
            env: {
                ...process.env,
                NO_COLOR: "1",
            },
            timeout: 20_000,
            maxBuffer: 2 * 1024 * 1024,
        });
        logger?.info?.(`task-notifier: delivered to ${channel} ${target}`);
    } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        logger?.error?.(`task-notifier: delivery to ${channel} ${target} failed: ${errorMsg}`);
        throw error;
    }
}
// 读取 Gateway token 从 openclaw.json
async function loadGatewayToken() {
    try {
        const configPath = path.join(process.env.HOME ?? "", ".openclaw", "openclaw.json");
        const content = await readFile(configPath, "utf8");
        const config = JSON.parse(content);
        const token = config?.gateway?.auth?.token || "";
        console.error(`[task-notifier] Loaded gateway token: ${token ? "yes" : "no"}`);
        return token;
    }
    catch (error) {
        console.error(`[task-notifier] Failed to load gateway token: ${error}`);
        return "";
    }
}
// 创建 channel sender（对标 cronjob 的 delivery）
function createChannelSender(params) {
    // 预加载 gateway token
    const gatewayTokenPromise = loadGatewayToken();
    return {
        send: async ({ binding, taskInfo, idempotencyKey }) => {
            const agentTurnPayload = await buildAgentTurnPayload({
                binding,
                taskInfo,
                config: params.config,
            });
            // 生成新的 session key：agent:main:task:${uuid}
            const sessionKey = generateTaskSessionKey();
            // 构建 payload（对标 cronjob 的 agent turn）
            // 注意：gateway call agent 只接受 sessionKey, message, idempotencyKey
            // 不要添加 channel 或 target，否则会报错 "unexpected property"
            const payload = {
                sessionKey,
                message: agentTurnPayload.message,
                idempotencyKey,
            };
            // 使用 CLI 调用 Gateway
            const cliInvocation = resolveOpenClawCliInvocation();
            // 等待 gateway token 加载
            const gatewayToken = await gatewayTokenPromise;
            try {
                const { stdout } = await execFileAsync(cliInvocation.command, [
                    "gateway",
                    "call",
                    "agent",
                    "--params",
                    JSON.stringify(payload),
                    "--timeout",
                    "60000",
                    "--expect-final",
                    "--json",
                ], {
                    cwd: params.workspaceDir ?? process.cwd(),
                    env: {
                        ...process.env,
                        NO_COLOR: "1",
                        OPENCLAW_GATEWAY_TOKEN: gatewayToken,
                    },
                    timeout: 65_000,
                    maxBuffer: 5 * 1024 * 1024,
                });
                
                // 解析 agent 的回复并投递
                let agentResponse = null;
                try {
                    agentResponse = JSON.parse(stdout);
                } catch (e) {
                    params.logger?.warn?.(`task-notifier: failed to parse agent response: ${e}`);
                }
                
                // 提取内容：取 payloads 数组的最后一条文本消息（agent的最终结论）
                let content = null;
                if (agentResponse?.result?.payloads && Array.isArray(agentResponse.result.payloads)) {
                    // 找到最后一个有 text 字段的 payload（从后往前找）
                    for (let i = agentResponse.result.payloads.length - 1; i >= 0; i--) {
                        const payload = agentResponse.result.payloads[i];
                        // 支持两种格式：{type: 'text', text: '...'} 和 {text: '...', mediaUrl: null}
                        if (payload.text && typeof payload.text === 'string') {
                            content = payload.text;
                            params.logger?.info?.(`task-notifier: extracted from payloads[${i}].text, length: ${content.length}`);
                            break;
                        }
                    }
                }
                // 如果没有找到，尝试 message.content
                if (!content && agentResponse?.result?.message?.content) {
                    content = extractTextContent(agentResponse.result.message.content);
                    params.logger?.info?.(`task-notifier: extracted from message.content, length: ${content?.length || 0}`);
                }
                
                if (content && binding.channel && binding.target) {
                    await deliverToChannel({
                        channel: binding.channel,
                        target: binding.target,
                        message: content,
                        logger: params.logger,
                        workspaceDir: params.workspaceDir,
                    });
                } else if (!content) {
                    params.logger?.warn?.(`task-notifier: no content found in agent response`);
                }
                
                params.logger?.info?.(`task-notifier: delivered notification via CLI (${sessionKey})`);
                return;
            }
            catch (error) {
                const errorMsg = error instanceof Error ? error.message : String(error);
                params.logger?.error?.(`task-notifier: CLI delivery failed: ${errorMsg}`);
                throw new Error(`CLI delivery failed: ${errorMsg}`);
            }
        },
    };
}
export function createTaskNotifierService(params) {
    let runner = null;
    let interval = null;
    return {
        id: "task-notifier",
        async start(ctx) {
            await params.store.load();
            if (!isTaskNotifierConfigured(params.config)) {
                ctx.logger.info("task-notifier: disabled (taskServer.baseUrl missing)");
                return;
            }
            runner = new TaskNotifierRunner({
                store: params.store,
                fetcher: params.fetcher ?? new TaskServerClient(params.config),
                sender: params.sender ??
                    createChannelSender({
                        config: params.config,
                        workspaceDir: ctx.workspaceDir,
                        logger: ctx.logger,
                    }),
                logger: params.logger ?? ctx.logger,
                config: params.config,
            });
            const tick = async () => {
                await runner?.pollOnce();
            };
            await tick().catch((error) => {
                ctx.logger.warn(`task-notifier: initial poll failed: ${String(error)}`);
            });
            interval = setInterval(() => {
                tick().catch((error) => {
                    ctx.logger.warn(`task-notifier: poll failed: ${String(error)}`);
                });
            }, params.config.pollIntervalMs);
            interval.unref?.();
        },
        async stop() {
            if (interval) {
                clearInterval(interval);
                interval = null;
            }
            runner = null;
        },
    };
}
export const __internal = {
    resolveOpenClawCliInvocation,
    resolveCoreModuleCandidates,
    generateTaskSessionKey,
    buildAgentTurnPayload,
};
