# Lizard

Run code in cloud sandboxes and ship apps on [Lizard (lizard.build)](https://lizard.build) by asking your agent.

## What to ask

- "Run this script in a sandbox and show me the output."
- "Deploy github.com/me/my-app and give me the URL."
- "Add Managed Postgres to my-app and set `DATABASE_URL`."
- "Why did the last deploy fail?"
- "Open a pull request on Lizard Git with this change."

## What you get

- **Lizard MCP**, the server at `https://lizard.build/mcp`. It gives your agent tools for Lizard Sandboxes, apps, Managed Postgres, Managed Redis, Managed Object Storage, Persistent Volumes, domains, secrets, logs and Lizard Git.
- **`lizard-core`**, a skill that tells your agent how to use those tools.

The plugin runs nothing on your computer. It has no hooks, no scripts and no local server.

## Set up

1. Install the plugin. In Claude Code:

   ```
   /plugin install lizard-build --marketplace lizard-build/lizard-mcp
   ```

2. Sign in to Lizard when your agent asks. You paste no key.
3. Ask "Which Lizard projects do I have?" to check that it works.

You need a Lizard account. A new account starts with a 7-day trial that includes $5 of usage; the trial needs a card. Lizard Pro costs $19 a month and includes $19 of usage. Above that you pay as you go. See the [prices](https://lizard.build/pricing).

## What your agent can do in your account

It can read, create, change and delete things in the Lizard workspaces and projects you can open. Sandboxes, apps, databases and storage cost money while they run.

Some tools need `confirm: true`: your agent must ask you first. Among them are the tools that start a sandbox or run code in it, delete something, show a secret, merge a pull request or send our team a support ticket. For the rest, such as a deploy or a new database, the approval settings of your app decide.

## What it sends

The plugin talks only to `https://lizard.build/mcp`. It sends what your agent puts in a tool call: names, settings, code to run, files to write and secrets you ask it to set. A support ticket goes out only after you agree to its text. The [privacy policy](https://lizard.build/privacy) says what Lizard keeps.

## Help

[Docs](https://lizard.build/docs/agents/) · [Support](https://lizard.build/support) · [Terms](https://lizard.build/terms)
