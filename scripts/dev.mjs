import concurrently from "concurrently";

const preview = process.argv.includes("--preview");
const webCommand = preview
  ? "pnpm --filter @project/web preview"
  : "pnpm --filter @project/web dev";

const { result } = concurrently(
  [
    { command: webCommand, name: "web" },
    { command: "pnpm --filter @project/signal dev", name: "signal" },
  ],
  { killOthersOn: ["success", "failure"] },
);

try {
  await result;
} catch {
  process.exitCode = 1;
}
