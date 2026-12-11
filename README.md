# opencode-agy

Use Google Antigravity (`agy`) for a task without leaving the OpenCode terminal
UI. Let OpenCode handle launch permission, then answer questions or review
Antigravity's action requests in the same session.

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
2. **Register the plugin and require launch confirmation.** Add the checkout
   path to `plugins` and the `agy` rule to `permissions` in
   `~/.config/opencode/opencode.jsonc`. Keep existing entries. If the plugin is
   already loaded, add only the permission rule.

   ```jsonc
   {
     "$schema": "https://opencode.ai/config.json",
      "plugins": ["/absolute/path/to/opencode-agy"],
      "permissions": [
        { "action": "agy", "resource": "*", "effect": "ask" }
      ]
   }
   ```

3. **Load the plugin.** Run `/reload` in OpenCode.

The rule covers both plan and edit modes. The plugin has no separate launch
form: if the effective rule is `ask`, OpenCode prompts before launch. An
effective `allow` skips that prompt; `deny` blocks the launch. See
[OpenCode permissions](https://opencode.ai/docs/permissions) for rule precedence.

## Use AGY in OpenCode

Both methods ask the OpenCode agent to call the same interactive `agy` tool.
Use `/agy` as a shortcut for a standalone task, or ask for `agy` in a regular
chat message as part of a broader task.

### Run `/agy`

1. **Enter `/agy` followed by your task** in the OpenCode prompt. The shortcut
   starts a normal OpenCode turn and asks the agent to call the `agy` tool.
2. **Respond to the OpenCode permission prompt.** With the `ask` rule above,
   approve or reject the `agy` launch. There is no second launch confirmation.
3. **Respond in the same session.** Answer any AGY questions in OpenCode. If AGY
   asks for permission to take an action, review it before choosing
   **Allow once** or **Deny**.
4. **Read the result in chat.** The tool result is part of the conversation.
   No separate dialog opens when AGY finishes. To reopen the last AGY result
   in the current session, use `/agy-latest`. For longer results, use
   `/agy-latest 2` to open page two.

#### Commands to try

**Review without editing**

```text
/agy Review src/checkout/. Ask whether to prioritize mobile layout or fewer steps.
```

**Edit specific files**

```text
/agy --edit Make the checkout responsive. Edit only src/checkout/Checkout.tsx and src/checkout/checkout.css.
```

**Pick an AGY model**

```text
/agy --model gemini-4-neon-high Review src/checkout/.
```

Use `agy models` in your terminal to see the slugs available to your account.
If you omit `--model`, AGY uses its default. Omit `--edit` to stay in plan mode.

Use OpenCode's normal stop action (`Esc` by default) to cancel the turn.

### Ask OpenCode to use the `agy` tool

Send a normal chat message that explicitly names the `agy` tool. OpenCode
applies the same launch permission rule as `/agy`. Questions and permissions
still appear in the same session, and AGY's result is part of the OpenCode
conversation.

#### Prompts to try

> Use the `agy` tool to review `src/checkout/` without editing files. Ask me
> whether to prioritize mobile layout or fewer steps.

> Use the `agy` tool to make checkout responsive. Edit only
> `src/checkout/Checkout.tsx` and `src/checkout/checkout.css`.

## What runs

- **Edits use review mode.** Name the files AGY should change.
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
