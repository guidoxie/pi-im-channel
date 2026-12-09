import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import guardExtension, {
  executeWorkspaceScript,
  resolveAndValidateWorkspacePath,
  validateToolCall,
  type GuardExtensionAPI,
} from "../src/runners/guard-extension.js";

function createTempWorkspace(): { root: string; workspace: string; outsideFile: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-im-guard-test-"));
  const workspace = path.join(root, "workspace");
  const scriptsDir = path.join(workspace, "scripts");
  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.writeFileSync(path.join(workspace, "README.md"), "# hello\n", "utf8");

  const outsideFile = path.join(root, "secret.txt");
  fs.writeFileSync(outsideFile, "TOP_SECRET", "utf8");

  return { root, workspace, outsideFile };
}

describe("guard-extension", () => {
  it("enforces tool allowlists per permissionProfile and always blocks bash", () => {
    const { root, workspace } = createTempWorkspace();
    try {
      // readonly
      assert.equal(
        validateToolCall(
          { toolName: "read", input: { path: "README.md" } },
          { workspaceDir: workspace, permissionProfile: "readonly" }
        ),
        undefined
      );
      assert.ok(
        validateToolCall(
          { toolName: "write", input: { path: "new.md" } },
          { workspaceDir: workspace, permissionProfile: "readonly" }
        )?.block
      );
      assert.ok(
        validateToolCall(
          { toolName: "run_workspace_script", input: { script: "ok.js" } },
          { workspaceDir: workspace, permissionProfile: "readonly" }
        )?.block
      );
      assert.ok(
        validateToolCall(
          { toolName: "bash", input: { command: "ls" } },
          { workspaceDir: workspace, permissionProfile: "readonly" }
        )?.block
      );

      // scripts
      assert.equal(
        validateToolCall(
          { toolName: "run_workspace_script", input: { script: "ok.js" } },
          { workspaceDir: workspace, permissionProfile: "scripts" }
        ),
        undefined
      );
      assert.ok(
        validateToolCall(
          { toolName: "edit", input: { path: "README.md" } },
          { workspaceDir: workspace, permissionProfile: "scripts" }
        )?.block
      );
      assert.ok(
        validateToolCall(
          { toolName: "bash", input: { command: "id" } },
          { workspaceDir: workspace, permissionProfile: "scripts" }
        )?.block
      );

      // workspace_rw
      assert.equal(
        validateToolCall(
          { toolName: "write", input: { path: "notes/today.md" } },
          { workspaceDir: workspace, permissionProfile: "workspace_rw" }
        ),
        undefined
      );
      assert.equal(
        validateToolCall(
          { toolName: "edit", input: { path: "README.md" } },
          { workspaceDir: workspace, permissionProfile: "workspace_rw" }
        ),
        undefined
      );
      assert.ok(
        validateToolCall(
          { toolName: "bash", input: { command: "whoami" } },
          { workspaceDir: workspace, permissionProfile: "workspace_rw" }
        )?.block
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("blocks path traversal, absolute outside paths, and symlink escapes", () => {
    const { root, workspace, outsideFile } = createTempWorkspace();
    try {
      const symlinkPath = path.join(workspace, "leak-link.txt");
      fs.symlinkSync(outsideFile, symlinkPath);

      assert.equal(resolveAndValidateWorkspacePath(workspace, "../secret.txt").ok, false);
      assert.equal(resolveAndValidateWorkspacePath(workspace, "/etc/passwd").ok, false);
      assert.equal(resolveAndValidateWorkspacePath(workspace, outsideFile).ok, false);
      assert.equal(resolveAndValidateWorkspacePath(workspace, "leak-link.txt").ok, false);
      assert.equal(resolveAndValidateWorkspacePath(workspace, "@../secret.txt").ok, false);

      // Valid paths inside workspace (including @ prefix and non-existent target file)
      assert.equal(resolveAndValidateWorkspacePath(workspace, "README.md").ok, true);
      assert.equal(resolveAndValidateWorkspacePath(workspace, "@README.md").ok, true);
      assert.equal(resolveAndValidateWorkspacePath(workspace, "nested/new-file.md").ok, true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("executes whitelisted workspace scripts safely and blocks traversal/symlinks/disallowed extensions", async () => {
    const { root, workspace, outsideFile } = createTempWorkspace();
    const prevSecret = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "sk-should-not-leak";
    try {
      const jsScript = path.join(workspace, "scripts", "echo_args.mjs");
      fs.writeFileSync(
        jsScript,
        `console.log(JSON.stringify({ args: process.argv.slice(2), leaked: Boolean(process.env.OPENAI_API_KEY) }));\n`,
        "utf8"
      );

      const okRes = await executeWorkspaceScript(workspace, "echo_args.mjs", ["foo", "bar"]);
      assert.equal(okRes.ok, true);
      const parsed = JSON.parse(okRes.output);
      assert.deepEqual(parsed.args, ["foo", "bar"]);
      assert.equal(parsed.leaked, false);

      // Disallowed extension
      const badExtFile = path.join(workspace, "scripts", "evil.rb");
      fs.writeFileSync(badExtFile, "puts 'hi'\n", "utf8");
      const badExt = await executeWorkspaceScript(workspace, "evil.rb");
      assert.equal(badExt.ok, false);

      // Path traversal
      const traversal = await executeWorkspaceScript(workspace, "../README.md");
      assert.equal(traversal.ok, false);

      // Symlink escape inside scripts/
      const escapedScript = path.join(workspace, "scripts", "escape.sh");
      fs.symlinkSync(outsideFile, escapedScript);
      const symlinkRes = await executeWorkspaceScript(workspace, "escape.sh");
      assert.equal(symlinkRes.ok, false);
    } finally {
      if (prevSecret === undefined) {
        delete process.env.OPENAI_API_KEY;
      } else {
        process.env.OPENAI_API_KEY = prevSecret;
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("registers run_workspace_script tool only when PI_IM_PERMISSION_PROFILE=scripts", () => {
    const { root, workspace } = createTempWorkspace();
    const prevDir = process.env.PI_IM_WORKSPACE_DIR;
    const prevProfile = process.env.PI_IM_PERMISSION_PROFILE;
    try {
      process.env.PI_IM_WORKSPACE_DIR = workspace;

      // readonly -> no custom tool registered
      process.env.PI_IM_PERMISSION_PROFILE = "readonly";
      const toolsReadonly: string[] = [];
      const mockPiReadonly: GuardExtensionAPI = {
        on: () => {},
        registerTool: (tool) => toolsReadonly.push(tool.name),
      };
      guardExtension(mockPiReadonly);
      assert.deepEqual(toolsReadonly, []);

      // scripts -> run_workspace_script registered
      process.env.PI_IM_PERMISSION_PROFILE = "scripts";
      const toolsScripts: string[] = [];
      const mockPiScripts: GuardExtensionAPI = {
        on: () => {},
        registerTool: (tool) => toolsScripts.push(tool.name),
      };
      guardExtension(mockPiScripts);
      assert.deepEqual(toolsScripts, ["run_workspace_script"]);
    } finally {
      if (prevDir === undefined) delete process.env.PI_IM_WORKSPACE_DIR;
      else process.env.PI_IM_WORKSPACE_DIR = prevDir;
      if (prevProfile === undefined) delete process.env.PI_IM_PERMISSION_PROFILE;
      else process.env.PI_IM_PERMISSION_PROFILE = prevProfile;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
