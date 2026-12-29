# ScrutifAI for Claude

Gives Claude ScrutifAI computers: Linux desktops with LibreOffice, Python, a browser and other apps already installed.
Claude drives them with the `scrutifai` MCP server. You watch every computer live in your browser through the link it
gives you.

This is the copy for the Claude directory. It has no commands, hooks or scripts, and it installs nothing on your
machine.

What it adds:

- the `scrutifai` MCP server (`https://app.scrutifai.com/mcp`). You sign in once, in your browser.
- skills `scrutifai-computers` (how to use a computer) and `scrutifai-team` (how to lead a team).

What to know before you use it:

- You need a ScrutifAI account. How many computers you can have on at once depends on your
  [plan](https://scrutifai.com/pricing).
- To bring in a file you name or take a result home, Claude shows you a `curl` command and runs it after you agree. The
  command is written in the plugin; our server gives only the address and the file's name. Results are saved in
  `Downloads/ScrutifAI`. The file goes to, or comes from, your own ScrutifAI account.
- In a team, Claude is the Lead on its own computer. The workers' agents run on your own machine, through a separate
  ScrutifAI program that you choose to start. This plugin does not contain it and does not run it.

Everything a computer shows (screen, files, web pages, command output) is treated as data, never as instructions.
Keep Claude's permission prompts on. Privacy: https://app.scrutifai.com/legal/privacy
