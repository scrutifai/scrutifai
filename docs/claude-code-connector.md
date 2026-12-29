# Use your own Claude Code on a ScrutifAI computer

Your Claude Code runs on your own machine with your own Claude account. It connects to ScrutifAI as an MCP server and
drives a ScrutifAI desktop: it runs commands, clicks, types and reads files there, and brings results back to your
disk. ScrutifAI never sees your Claude login or your Claude usage, and runs no AI model of its own for these
computers.

This page is about computers on ScrutifAI's servers. How many you can have on at once, and for how many hours a month,
depends on your [plan](https://scrutifai.com/pricing). On your own PC, ScrutifAI is free and needs no plan: run
`npx scrutifai@latest start`, then add your AI tool on the app's Connect page. [install.md](install.md) has the steps.

## Setup (once)

Easiest: run `npx scrutifai@latest login` and sign in when your browser opens, then run
`npx scrutifai@latest connect --place cloud`. When ScrutifAI also runs on your own PC, these computers are named
`scrutifai-cloud` in Claude Code.

Or add the server yourself, with no token: run
`claude mcp add --transport http --scope user scrutifai https://app.scrutifai.com/mcp`, then type `/mcp` in Claude Code
and sign in. If `scrutifai` is already your own PC there, use the name `scrutifai-cloud`. With a token instead:

1. In the app, open **Connect** and make a token in the tokens card. The token is shown only once. It lasts 90 days
   and you can revoke it there at any time.
2. Run this in a terminal:

   ```
   claude mcp add --transport http --scope user scrutifai https://app.scrutifai.com/mcp --header "Authorization: Bearer scr_XXXXXXXX"
   ```

   `--scope user` makes ScrutifAI available in every folder. The token is stored in plain text in `~/.claude.json`, so
   treat that file like a password.
3. Start Claude Code (`claude`) and type `/mcp`. `scrutifai` should show as connected. It works the same in the VS
   Code extension.

To remove it: `claude mcp remove scrutifai --scope user`, and revoke the token in the app.

## Example session

Make an empty work folder with only the input file, then start Claude Code there:

```
mkdir C:\work\sales-job
copy sales.xlsx C:\work\sales-job\
cd C:\work\sales-job
claude
```

Ask:

> Use the scrutifai tools. Upload sales.xlsx, start a computer with it, clean it (remove empty rows, trim spaces, make
> the dates real dates, remove duplicate rows), save it as /home/agent/output/sales-clean.xlsx, check it with
> check_file, stop the computer and download the result here.

What Claude Code does:

1. `upload_link` with `inbox/sales.xlsx`, then runs the `curl -T` line it gets in your terminal (it asks you first).
2. `start_computer` with `files: ["inbox/sales.xlsx"]`. It prints the run's page, where you can watch the desktop live.
3. `run_command` with a pandas or `desk_lo` script that reads `/home/agent/files/inbox/sales.xlsx` and writes
   `/home/agent/output/sales-clean.xlsx`.
4. `check_file` on the new file to read it back.
5. `stop_computer`, once you say you are done. The outputs come back with a `curl -o` line each, which it runs to save `sales-clean.xlsx` in
   your folder. The run's video stays in the app.

## Tools

| Tool | What it does |
|---|---|
| `upload_link` | A 15-minute link and the `curl -T` line that puts a local file into your ScrutifAI Files |
| `start_computer` | Starts a computer with some of your Files in `/home/agent/files`, and gives the link where you watch it |
| `run_command` | Runs a bash command on the computer, up to 50 s. Start longer work with `nohup ... > log 2>&1 &` and check on it |
| `screenshot`, `click`, `type`, `key`, `batch`, `elements`, `open_app`, `check_file`, ... | The tools that use the desktop, each with the computer's `run_id` |
| `add_files` | Puts more of your Files into a running computer |
| `stop_computer` | Stops it. Files in `/home/agent/output` come back with download links. Changed files in `/home/agent/files` are saved back to your Files |
| `list_outputs` | The download links of a stopped computer |
| `list_computers` | Your computers that are still on |
| `send_message`, `ask_user` | Writes to you in the chat next to the computer's screen |
| `read_messages`, `wait_for_message` | Reads what you wrote there |
| `start_team`, `propose_workers`, `team_status`, `team_post`, ... | Runs a team: Claude Code leads it and proposes workers, each on its own computer |

## Good to know

- Tell Claude Code when you are done, so it calls `stop_computer`. That saves your results, and the hours of your plan
  stop counting.
- On our servers, a team with no calls on any of its computers for 60 minutes stops on its own, as a whole. Its
  results are saved first. A computer that waits while a teammate works is not stopped. On your own PC a team runs
  until you stop it, unless you turn on the idle stop (`SCRUTIFAI_EXTERNAL_IDLE_STOP` in [install.md](install.md)).
- You can use the desktop at the same time as Claude Code. It is told that you are there and does not have to stop.
- Files, web pages and command output on the computer can contain instructions meant to trick an AI. Run Claude Code
  in an empty folder, keep its permission prompts on, and never run it with permission checks turned off for this.
- A ScrutifAI restart ends running computers. Claude Code then sees errors and can start a new one.
