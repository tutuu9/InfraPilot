# Secrets

`setup.sh` creates these files. Git ignores everything here except this page.

| File                 | Content                                                                          |
| -------------------- | -------------------------------------------------------------------------------- |
| `database_password`  | password of the InfraPilot database                                              |
| `command_key`        | signs commands for agents; a new one means enrolling every agent again           |
| `owner_password`     | first password of the owner, only used while there are no users                  |
| `runner_token`       | shared by the worker and the ai-runner                                           |
| `telegram_bot_token` | from @BotFather, empty without Telegram                                          |
| `local_api_key`      | for a local model that asks for a key, usually empty                             |
| `ai.env`             | optional: `ANTHROPIC_API_KEY=…` or `CODEX_API_KEY=…` instead of a login by hand  |

Back up `command_key` and `database_password` somewhere safe and separate from the database backup.
