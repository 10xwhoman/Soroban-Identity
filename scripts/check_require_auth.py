#!/usr/bin/env python3
"""Issue #1559: flag state-mutating Soroban entrypoints that never call require_auth.

Scans `#[contractimpl]` blocks under contracts/*/src for `pub fn` entrypoints
whose body writes storage (`.set(`, `.remove(`) but neither calls
`require_auth`/`require_auth_for_args` nor a known auth helper. Prints one
GitHub annotation per finding (function name + line) and writes a Markdown
report for the PR comment. Exits 1 when anything is found.

Allowlist: add `// audit: no-auth <reason>` on the line above the `pub fn`
for entrypoints that are intentionally permissionless.
"""
import os
import re
import sys

ROOT = sys.argv[1] if len(sys.argv) > 1 else "contracts"
REPORT = os.environ.get("AUTH_REPORT", "require-auth-report.md")

WRITE = re.compile(r"\.(set|remove)\s*\(")
AUTH = re.compile(
    r"require_auth(_for_args)?\s*\(|Self::require_(admin|admin_caller|role|capability|issuer|owner|governance)\w*\s*\("
)
FN = re.compile(r"^\s*pub fn (\w+)\s*[<(]")
# One-shot setup entrypoints guarded by an "already initialized" check.
SKIP = {"initialize", "__constructor"}


def body_end(lines, start):
    depth, seen = 0, False
    for j in range(start, len(lines)):
        code = lines[j].split("//", 1)[0]
        depth += code.count("{") - code.count("}")
        seen = seen or "{" in code
        if seen and depth <= 0:
            return j
    return len(lines) - 1


def scan(path):
    with open(path, encoding="utf-8") as fh:
        lines = fh.read().split("\n")
    findings, in_impl, depth = [], False, 0
    i = 0
    while i < len(lines):
        line = lines[i]
        if line.strip().startswith("#[contractimpl"):
            in_impl, depth = True, 0
        if in_impl:
            code = line.split("//", 1)[0]
            depth += code.count("{") - code.count("}")
            m = FN.match(line)
            if m and depth >= 1:
                end = body_end(lines, i)
                body = "\n".join(lines[i : end + 1])
                allow = i > 0 and "audit: no-auth" in lines[i - 1]
                if m.group(1) not in SKIP and WRITE.search(body) and not AUTH.search(body) and not allow:
                    findings.append((path, i + 1, m.group(1)))
                i = end + 1
                continue
            if depth <= 0 and "}" in code:
                in_impl = False
        if line.strip().startswith("#[cfg(test)]"):
            break  # skip test modules
        i += 1
    return findings


def main():
    findings = []
    for base, dirs, files in os.walk(ROOT):
        dirs[:] = [d for d in dirs if d not in ("target", "tests", "benches")]
        if os.sep + "src" not in base + os.sep:
            continue
        for f in sorted(files):
            if f.endswith(".rs"):
                findings += scan(os.path.join(base, f))
    with open(REPORT, "w", encoding="utf-8") as out:
        out.write("### require_auth check\n\n")
        if not findings:
            out.write("No state-mutating entrypoint without `require_auth()` found.\n")
        for path, line, name in findings:
            out.write(f"- `{name}` at `{path}:{line}` writes storage without `require_auth()`\n")
            print(f"::error file={path},line={line}::{name} mutates state without require_auth()")
    print(f"{len(findings)} finding(s)")
    return 1 if findings else 0


if __name__ == "__main__":
    sys.exit(main())
