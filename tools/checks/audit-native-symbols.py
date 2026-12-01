"""Explicit CI-only AST/linked archive inventory. Never delete source."""
import argparse
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import tempfile

if os.environ.get("GITHUB_ACTIONS") != "true":
    raise SystemExit("Native AST audit requires the existing GitHub Actions native audit job")

parser = argparse.ArgumentParser()
parser.add_argument("--symbol", required=True, action="append")
args = parser.parse_args()
if any(not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name) for name in args.symbol):
    parser.error("Use explicit C++ identifier names")
symbols = sorted(set(args.symbol))
target = re.compile(r"\b(?:" + "|".join(re.escape(name) for name in symbols) + r")\b")
root = Path(__file__).resolve().parents[2]
build = root / "build-native/cmake/pando-core"
output = root / "test-results/reference-audit"
output.mkdir(parents=True, exist_ok=True)
db = json.loads((build / "compile_commands.json").read_text(encoding="utf-8"))
decl = re.compile(r"\b(?:FunctionDecl|CXXMethodDecl|CXXConstructorDecl|CXXDestructorDecl|VarDecl|EnumDecl|CXXRecordDecl)\b")
ref = re.compile(r"\b(?:DeclRefExpr|MemberExpr)\b")
rows = []
for entry in db:
    directory = Path(entry["directory"]).resolve()
    source = Path(entry["file"])
    source = (directory / source).resolve() if not source.is_absolute() else source.resolve()
    if not directory.is_relative_to(build) or not source.is_relative_to(root):
        raise RuntimeError("Compilation database escaped the fixed native build/source roots")
    command = entry.get("arguments") or shlex.split(entry["command"])
    # A configured compiler-cache launcher may prefix Clang. Execute the
    # compiler directly for this read-only AST pass, not the cache wrapper.
    compiler = next((i for i, value in enumerate(command)
                     if re.fullmatch(r"clang(?:\+\+)?(?:-[0-9.]+)?", Path(value).name)), None)
    if compiler is None:
        raise RuntimeError("Clang compilation database required")
    command = command[compiler:]
    cleaned = []
    i = 0
    while i < len(command):
        arg = command[i]
        if arg in ("-o", "-MF", "-MT", "-MQ"):
            i += 2
            continue
        if arg in ("-c", "-MD", "-MMD", "-MP"):
            i += 1
            continue
        cleaned.append(arg)
        i += 1
    cleaned += ["-fsyntax-only", "-Xclang", "-ast-dump", "-Xclang", "-ast-dump-filter=pandoeditor"]
    matches = []
    declarations = references = 0
    with tempfile.TemporaryFile(mode="w+", encoding="utf-8") as err:
        process = subprocess.Popen(cleaned, cwd=directory, stdout=subprocess.PIPE,
                                   stderr=err, text=True, errors="replace")
        for text in process.stdout:
            declarations += bool(decl.search(text))
            references += bool(ref.search(text))
            if target.search(text):
                matches.append(text.strip()[:1500])
        code = process.wait()
        err.seek(0)
        errors = err.read()[-5000:] if code else ""
    row = {"file": source.relative_to(root).as_posix(), "returncode": code,
           "declarationNodes": declarations, "referenceNodes": references, "matches": matches, "errors": errors}
    rows.append(row)
    print(row["file"], "AST exit", code, "matching nodes", len(matches), flush=True)

archives = list(build.rglob("libpandoeditor_core.a"))
if len(archives) != 1 or not rows:
    raise RuntimeError("Expected one built core archive and nonempty compilation database")
def inventory(flag):
    text = subprocess.check_output(["nm", "-C", flag, str(archives[0])], text=True, errors="replace")
    return [line for line in text.splitlines() if target.search(line)]

report = {"schema": "pando-native-symbol-audit-v2",
          "commit": subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip(),
          "symbols": symbols, "translationUnits": len(rows),
          "astFailures": sum(row["returncode"] != 0 for row in rows), "rows": rows,
          "definedSymbols": inventory("--defined-only"), "undefinedSymbols": inventory("--undefined-only"),
          "limitations": "Native AST and archive symbols do not establish complete runtime reachability. Inlining, templates, external consumers, WASM bindings, dynamic dispatch and the linker can change apparent usage."}
report["complete"] = report["astFailures"] == 0
(output / "native-symbols.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
print(json.dumps({key: value for key, value in report.items() if key != "rows"}, indent=2))
if not report["complete"]:
    raise SystemExit(1)
