import dotenv from "dotenv";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// This resolves to the repository root for both `src/` (tsx) and `dist/` (Node).
const projectRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));

dotenv.config({
  path: resolve(projectRoot, ".secrets", ".env"),
  quiet: true,
});
