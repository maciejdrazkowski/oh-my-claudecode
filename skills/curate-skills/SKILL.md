---
name: curate-skills
description: "Manual review of learned skills: proposes merges and patches for overlapping or stale skills, applies them only after the user agrees, backs up first and archives instead of deleting."
disable-model-invocation: true
---

# Curate Skills

Use this skill only when the user asks to review, merge or clean up learned skills. It is invoked by hand; it does not run in the background and it does not use a helper model.

## Rules

- Never delete a file. Old skills go to the archive with `omc skill-curator archive <name>`.
- Make no change before the user agrees to a specific proposal.
- Back up before the first change with `omc skill-curator backup`.
- Work in the foreground in this session.

## Procedure

1. Run `omc skill-curator status --json` and read the rows. Pinned and locked skills are not changed; say which ones you left alone.
2. Find overlaps: skills with the same triggers or the same problem. Find stale ones: rows whose `decision` is `stale` or `archive`.
3. Write the proposal as a numbered list. For each item give the skill names, the action (merge into a named skill, patch a named skill, or archive it), and the reason from the status row. Ask for consent, then stop.
4. After consent, run `omc skill-curator backup`, then apply only the agreed items. For a merge, write the merged content into the surviving skill file, then archive the old files with `omc skill-curator archive <name>`.
5. Report every archive path. Each archived skill comes back with `omc skill-curator restore <name>`.

## Limits

- Project skills (`.omc/skills`, `.agents/skills`) are reported only.
- Plugin skills are not learned skills; leave them alone.
- Run `restore` only when the user asks for it.
