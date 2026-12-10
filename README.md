# opencode-agy

Use Google Antigravity (`agy`) for a task without leaving the OpenCode terminal
UI. Confirm the launch, then answer questions or review permission requests in
the same session.

## What Google's terms allow

[Google Antigravity's Terms of Service, section 6](https://antigravity.google/terms/)
explicitly allow a third-party UI to use the unmodified Antigravity runtime
through ACP. This plugin launches the official `agy acp` process. Antigravity
handles your sign-in and quota; the plugin does not copy OAuth tokens, share
accounts, or expose AGY as a model provider in `/models`.

Sign in with your own account. If your organization manages it, check the terms
and policies that apply to that account.

## Install from a local checkout

Use the **OpenCode V2 terminal UI**. This preview targets Linux and macOS; it was
tested on Linux with OpenCode 2.5.1 and Antigravity CLI 1.5.27.

1. **Sign in to Antigravity.** Install the [official CLI](https://antigravity.google/docs/install)
   and run `agy` on the machine and as the user running the OpenCode server.
   If the server runs in a container, sign in there.
2. **Register the plugin.** Add the absolute path to this checkout to
   `plugins` in `~/.config/opencode/opencode.jsonc`. Keep any existing entries.

   ```jsonc
   {
     "$schema": "https://opencode.ai/config.json",
     "plugins": ["/absolute/path/to/opencode-agy"]
   }
   ```

3. **Load the plugin.** Run `/reload` in OpenCode.

## Use AGY in OpenCode

1. **Open an OpenCode session in your project.** Send a normal chat message that
   explicitly asks for the `agy` tool. This plugin does not add a `/agy` command.
2. **Review the task.** Check the brief, mode, and model (if specified) in the
   launch form. Select **Launch once** to start or **Cancel** to stop.
3. **Respond in the same session.** Answer any AGY questions in OpenCode. If AGY
   asks for permission to take an action, review it before choosing
   **Allow once** or **Deny**.

### Prompts to try

**Review without editing**

> Use the `agy` tool to review `src/checkout/`. Do not edit files. Ask me whether
> to prioritize mobile layout or the number of checkout steps.

**Implement a scoped change**

> Use the `agy` tool to make the checkout form responsive. Only edit
> `src/checkout/Checkout.tsx` and `src/checkout/checkout.css`.

**Pick an AGY model**

> Use the `agy` tool with `gemini-4-neon-high` to review `src/checkout/`. Do not
> edit files.

Use `agy models` in your terminal to see the slugs available to your account.
If you omit the model, AGY uses its own default.

## What runs

- **Plan mode by default.** To make changes, explicitly ask AGY to edit and
  name the files it should work on. Implementation uses AGY's review mode.
- **Your permission settings still apply.** OpenCode can block the launch, and
  AGY decides which actions need review under its own rules. The plugin does
  not approve actions for you. ACP does not restrict filesystem access.
- **One attempt per request.** If AGY fails, the plugin reports the error and
  does not retry automatically.

## If OpenCode cannot find AGY

Run `agy acp --help` in the OpenCode server's environment. If the command works
but the plugin still cannot find it, run `command -v agy` and set the resulting
absolute path in `options.executable`. The plugin checks standard installation
directories rather than searching `PATH`.

```jsonc
{
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-agy",
      "options": { "executable": "/absolute/path/to/agy" }
    }
  ]
}
```
