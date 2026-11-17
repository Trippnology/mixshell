# Example: {Short title — what's being requested}

> **Template.** Copy this file to `issues/{NNN}-{slug}.md` — next free integer,
> zero-padded to 3 digits, plus a kebab-case title slug (e.g. `002-add-dark-mode.md`)
> — and replace everything below. Delete this blockquote. Keep the section
> structure — it's the contract.
>
> See `AGENTS.md` → **Conventions** for the file lifecycle.

One short paragraph framing the problem. What's broken, missing, or undesirable,
and why it matters. Cite evidence with `path/file.js:line` so the next reader
(an agent or future-you) can find the spot immediately. Keep the _what + why_
here; leave the _how_ for the Solution section below.

**Priority: medium (non-blocker).**
<!-- Omit the priority line entirely if it isn't decided yet. -->
**Status: deferred.**
<!-- Optional. If used, the next paragraph must explain what unblocks it. -->

## Requirements

Each bullet is one acceptance criterion — a single, checkable "done" test.

- Concrete behaviour the system must exhibit after the fix.
- Name the file, route, model, or function that must change (`app/routes/foo.js:42`).
- One idea per bullet — split compound requirements into separate items.
- Prefer "X must do Y" over "consider doing X" — leaves no ambiguity at review time.

## Solution (known)

<!-- Optional. Omit entirely when the approach is open and you want to discuss
     options first. Include it when the path is clear and you want to record
     the reasoning before implementation drifts. -->

- Implementation sketch in bullets — the shape, not full code.
- Call out decision points and their tradeoffs.
- Reference patterns to mirror: "port X from mercury", "match the shape of
  `app/routes/bar.js`", "reuse the helper in `lib/utils.js`".
- Note any prerequisites that block landing (ops changes, schema migrations,
  dependency upgrades, replica-set conversion, etc.).

## Notes

<!-- Optional. Use for links, related issues, follow-ups. Omit if empty. -->

- Related: `issues/012-broken-widgets.md` (touches the same code path).
- Reference: <https://example.com/spec> for the underlying spec.
