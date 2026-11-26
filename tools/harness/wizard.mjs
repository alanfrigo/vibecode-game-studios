import { createInterface } from "node:readline";
import { nativeCapabilities } from "./native-hooks.mjs";
import { profileLimitations, targets } from "./profiles.mjs";

const nativeHost = "claude-code";
const menu = [nativeHost, ...targets];
const cancel = new Set(["", "0", "no", "n", "cancel", "q", "quit"]);

/** Guide a project-local install using the same validated plan as the manual CLI. */
export async function runWizard({ root, input, output, protection, install }) {
  const reader = createInterface({ input, output, terminal: Boolean(input.isTTY && output.isTTY), crlfDelay: Infinity });
  const lines = reader[Symbol.asyncIterator]();
  let interrupted = false;
  reader.on("SIGINT", () => {
    interrupted = true;
    reader.close();
  });
  const say = (text) => output.write(`${text}\n`);
  const ask = async (question) => {
    say(question);
    const { value, done } = await lines.next();
    return interrupted || done ? "" : value.trim().toLowerCase();
  };
  const reportFiles = (label, files) => {
    say(`${label} (${files.length}):`);
    for (const file of files) say(`  ${file}`);
  };

  try {
    say("Vibecode Game Studio setup");
    say(`Project: ${root}`);
    menu.forEach((host, index) => say(`  ${index + 1}. ${host === nativeHost ? "Claude Code (already native; claude-code)" : host}`));
    let host;
    while (!host) {
      const choice = await ask("Choose a harness by number or name (Enter to cancel):");
      if (cancel.has(choice)) {
        say("Cancelled. No files changed.");
        return;
      }
      host = /^\d+$/.test(choice) ? menu[Number(choice) - 1] : menu.find((entry) => entry === choice);
      if (!host) say("Unknown harness. Choose a number or name from the list.");
    }
    if (host === nativeHost) {
      say("Claude Code already uses this checkout’s native .claude configuration. No files changed.");
      return;
    }

    const result = await install(host, async ({ written, unchanged, removed, stateFiles, warnings }) => {
      say(`Project-local install plan for ${host}`);
      reportFiles("Create or update", written);
      reportFiles("Remove stale generated files", removed);
      reportFiles("Update installer state", stateFiles);
      reportFiles("Leave unchanged", unchanged);
      for (const warning of warnings) say(`Warning: ${warning}`);
      say(`Runtime protection: ${protection}`);
      const native = nativeCapabilities(host);
      if (native) {
        say(`Native hook registration: ${native.path} (${native.events.join(", ")})`);
        for (const gap of native.gaps) say(`  - ${gap}`);
      } else {
        say("No native hook registration from the shared hook bridge for this harness.");
      }
      for (const limitation of profileLimitations(host)) say(`  - ${limitation}`);
      const answer = await ask("Apply this plan? [y/N]");
      return answer === "y" || answer === "yes";
    });
    if (!result) say("Cancelled. No files changed.");
    else say(`${host}: ${result.written.length} written, ${result.unchanged.length} unchanged, ${result.removed.length} removed.`);
  } finally {
    reader.close();
  }
}
