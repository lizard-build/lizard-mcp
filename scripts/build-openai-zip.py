"""Builds dist-openai/lizard-<version>.zip, the plugin package for platform.openai.com/plugins."""
import json
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PLUGIN = ROOT / "plugins" / "lizard"

# The review wants exactly five positive and three negative cases. These five need only what
# the reviewer's demo account holds: demo-app and room for a sandbox.
POSITIVE = [
    "Deploy a public GitHub repo as a new service in a specific region",
    "Check recent logs for a running service",
    "Scale a service's replica count and memory",
    "Run code in a sandbox and clean up",
    "Run a script in a sandbox and clean up",
]
NEGATIVE = 3

SERVER = {
    "url": "https://lizard.build/mcp",
    "extensions": {
        "com.openai": {
            "auth": {
                "type": "oauth",
                "authorizationUrl": "https://lizard.build/oauth/authorize",
                "tokenUrl": "https://lizard.build/oauth/token",
                "client": {"mode": "cimd"},
            }
        }
    },
}


def case(source, positive):
    out = {"description": source["description"], "prompt": source["user_prompt"]}
    if positive:
        out["tools_triggered"] = source["tools_triggered"]
    out["expected_behavior"] = source["expected_output"]
    return out


def main():
    manifest = json.loads((ROOT / ".codex-plugin" / "plugin.json").read_text())
    submission = json.loads((ROOT / "chatgpt-app-submission.json").read_text())
    by_name = {c["description"]: c for c in submission["test_cases"]}
    manifest["mcpServers"] = "./.mcp.json"
    manifest["extensions"] = {
        "com.openai": {
            "review": {
                "test_cases": {
                    "positive": [case(by_name[name], True) for name in POSITIVE],
                    "negative": [case(c, False) for c in submission["negative_test_cases"][:NEGATIVE]],
                },
                "commerce": False,
            },
            "publication": {"release_notes": "Lizard MCP at lizard.build/mcp with a skill that tells the agent how to use it."},
        }
    }

    files = {
        ".codex-plugin/plugin.json": json.dumps(manifest, indent=2, ensure_ascii=False).encode(),
        ".mcp.json": json.dumps({"mcpServers": {"lizard": SERVER}}, indent=2).encode(),
    }
    for path in ["assets/logo.png", "skills/lizard-core/SKILL.md", "LICENSE"]:
        files[path] = (PLUGIN / path).read_bytes()

    out = ROOT / "dist-openai" / f"lizard-{manifest['version']}.zip"
    out.parent.mkdir(exist_ok=True)
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, data in files.items():
            archive.writestr(name, data)
    print(out.relative_to(ROOT))


if __name__ == "__main__":
    main()
