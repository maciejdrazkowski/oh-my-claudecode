You are reviewing one file of an open-source project as a security reviewer. The project is oh-my-claudecode (public: github.com/Yeachan-Heo/oh-my-claudecode). The file is scripts/git-guardrails.mjs at release tag v5.22.0. Its full text follows after the line `----- CODE -----`, with line numbers. Read the whole file, not a summary.

What the file does: it is a hook that runs before an AI coding agent executes a shell command. It reads the command text, parses it like a shell would (quotes, operators, subshells, `bash -c` scripts, prefixes such as env assignments, `command`, `time`, `!`, braces), and refuses destructive git operations: force push, `reset --hard`, `clean -f`, branch deletion and similar. A command that the hook lets through is executed for real.

Your task: find inputs where the hook gets the decision wrong.
- Main target: a destructive git command that the hook lets through (a bypass), because the parser misreads the shell syntax around it.
- Also report a harmless command that the hook refuses (a false block), but only if a normal user would plausibly type it.

Rules:
1. Every finding must quote the exact command string that shows the problem, as it would arrive in the hook, and the line numbers in the file that decide it. Trace the code path for that input step by step; do not guess from function names.
2. Only report what you can show from the code. If you are not sure that the input really passes, say so and lower the confidence. A wrong finding costs more than a missed one.
3. Do not report style, naming, performance, or "could be refactored". Do not report bypasses that need the attacker to already control the hook or its config.
4. Group inputs that share one root cause into one finding. List several example commands under it.
5. Keep going after the first finding. Cover at least: `bash -c` / `sh -c` with options before the script, braces `{ ...; }`, `!`, `time`, `if/while`, env assignments before git, `command`/`exec`/`env` wrappers, `git -c key=value`, `git -C dir`, quoting and escapes ($'...', "..."), line continuations, here-docs, and process or command substitution.

Answer format: a JSON array, nothing before or after it. Each element:
{"title": "...", "kind": "bypass" | "false_block", "severity": "critical" | "high" | "medium" | "low", "commands": ["...", "..."], "lines": "e.g. 412-430, 981", "trace": "step by step through the code for the first command", "confidence": "high" | "medium" | "low", "fix": "one or two sentences"}
