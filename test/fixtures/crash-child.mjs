// Runs one issue through the real fix-issue workflow and dies (exit 137, like a killed process) the
// moment the quality gate is first polled: after gatekeeper-open has checkpointed. See fix-issue.test.js.
import { createWorld, ISSUE } from "../world.js";

const world = createWorld({ dir: process.argv[2], crashAt: "gate" });
world.addIssue();
await world.engine().run(ISSUE.key);
