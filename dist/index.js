import path from "node:path";
import { isTaskNotifierConfigured, resolveTaskNotifierConfig } from "./src/config.js";
import { createTaskNotifierService } from "./src/service.js";
import { TaskNotifierStore } from "./src/store.js";
import { createTaskNotifierBindTool, TASK_NOTIFIER_AGENT_GUIDANCE } from "./src/tool.js";
const plugin = {
    id: "task-notifier",
    name: "Task Notifier",
    description: "Track external background tasks and post completion updates back into the original OpenClaw conversation.",
    register(api) {
        const config = resolveTaskNotifierConfig(api.pluginConfig);
        const stateDir = api.runtime.state.resolveStateDir();
        const store = new TaskNotifierStore(path.join(stateDir, "task-notifier", "bindings.db"));
        api.registerTool((ctx) => createTaskNotifierBindTool({
            store,
            config,
            sessionKey: ctx.sessionKey,
            agentId: ctx.agentId,
        }));
        api.registerService(createTaskNotifierService({
            config,
            store,
        }));
        if (isTaskNotifierConfigured(config)) {
            api.on("before_prompt_build", async () => ({
                prependSystemContext: TASK_NOTIFIER_AGENT_GUIDANCE,
            }));
        }
    },
};
export default plugin;
