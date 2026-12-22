"""Эксперимент с опубликованным bsl-analyzer-app 0.4.7. Требуется Python 3."""
import json
import os
from pathlib import Path
import queue
import subprocess
import sys
import tempfile
import threading
import time

SOURCE = """Процедура Тест()
    А = А;
    Б = Б;
    // bsl-analyzer:off NoSuchRule
КонецПроцедуры
"""
PROTECTED = "UnknownSuppressionCode"


class Lsp:
    def __init__(self, binary, root, module):
        self.uri = module.as_uri()
        self.process = subprocess.Popen(
            [binary, "lsp"], cwd=root, stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        )
        self.messages = queue.Queue()
        threading.Thread(target=self.read, daemon=True).start()
        self.send("initialize", {
            "processId": os.getpid(), "rootUri": root.as_uri(),
            "capabilities": {}, "workspaceFolders": [
                {"uri": root.as_uri(), "name": root.name}
            ],
        }, 1)
        self.wait(lambda msg: msg.get("id") == 1 and "result" in msg)
        self.send("initialized", {})
        self.send("textDocument/didOpen", {"textDocument": {
            "uri": self.uri, "languageId": "bsl", "version": 1,
            "text": module.read_text(encoding="utf-8"),
        }})

    def read(self):
        stream = self.process.stdout
        while True:
            headers = {}
            while True:
                line = stream.readline()
                if not line:
                    return
                if line == b"\r\n":
                    break
                key, value = line.decode().split(":", 1)
                headers[key.lower()] = value.strip()
            self.messages.put(json.loads(stream.read(int(headers["content-length"]))))

    def send(self, method, params, request_id=None):
        msg = {"jsonrpc": "2.0", "method": method, "params": params}
        if request_id is not None:
            msg["id"] = request_id
        body = json.dumps(msg).encode()
        self.process.stdin.write(f"Content-Length: {len(body)}\r\n\r\n".encode() + body)
        self.process.stdin.flush()

    def wait(self, predicate):
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            try:
                msg = self.messages.get(timeout=0.5)
            except queue.Empty:
                self.send("$/setTrace", {"value": "off"})
                continue
            if predicate(msg):
                return msg
        raise RuntimeError("Не получено ожидаемое сообщение LSP")

    def diagnostics(self, expected):
        def matches(msg):
            if msg.get("method") != "textDocument/publishDiagnostics":
                return False
            params = msg["params"]
            if params["uri"] != self.uri:
                return False
            actual = sorted((d["code"], d["range"]["start"]["line"])
                            for d in params["diagnostics"])
            print("LSP:", actual, flush=True)
            return actual == sorted(expected)
        self.wait(matches)

    def close(self):
        try:
            self.send("shutdown", None, 2)
            self.wait(lambda msg: msg.get("id") == 2)
            self.send("exit", None)
            self.process.wait(timeout=5)
        finally:
            if self.process.poll() is None:
                self.process.kill()
                self.process.wait()


def probe(binary, root):
    (root / "src").mkdir()
    (root / "src/Configuration.xml").write_text("<Configuration/>", encoding="utf-8")
    module = root / "src/Main.bsl"
    module.write_text(SOURCE, encoding="utf-8")
    original = module.read_bytes()
    (root / "bsl-analyzer.toml").write_text(
        '[source]\nroot = "src"\n[diagnostics.baseline]\npath = "baseline.json"\n',
        encoding="utf-8",
    )
    baseline = root / "baseline.json"

    def cli(action):
        result = subprocess.run(
            [binary, "diagnostics", "baseline", action, "-s", ".", "--format", "json"],
            cwd=root, capture_output=True, text=True, timeout=60,
        )
        data = json.loads(result.stdout)
        assert (result.returncode == 0) == data["success"], result.stderr
        print("CLI:", action, result.returncode,
              {key: data[key] for key in ("added", "removed", "unchanged")}, flush=True)
        return data

    cli("create")
    full = json.loads(baseline.read_text(encoding="utf-8"))
    entries = full["diagnostics"]
    assert PROTECTED not in {e["code"] for e in entries}
    one = [e for e in entries if e["code"] == "SelfAssign" and e["snippet"] == "А = А;"]
    assert len(one) == 1
    all_visible = [(e["code"], e["range"]["start_line"]) for e in entries] + [(PROTECTED, 3)]

    def publish(selected):
        temp = baseline.with_suffix(".tmp")
        temp.write_text(json.dumps({**full, "diagnostics": selected}, ensure_ascii=False),
                        encoding="utf-8")
        temp.replace(baseline)

    publish([])
    lsp = Lsp(binary, root, module)
    try:
        lsp.diagnostics(all_visible)
        publish(one)
        lsp.diagnostics([item for item in all_visible if item != ("SelfAssign", 1)])
        checked = cli("check")
        assert checked["unchanged"] == 1 and checked["added"] == len(entries)
        publish(entries)
        lsp.diagnostics([(PROTECTED, 3)])
        assert module.read_bytes() == original
    finally:
        lsp.close()

    lsp = Lsp(binary, root, module)
    try:
        lsp.diagnostics([(PROTECTED, 3)])
        publish([])
        lsp.diagnostics(all_visible)
    finally:
        lsp.close()

    publish(entries)
    # Сдвиг строк, новое уникальное и новое идентичное присваивание до принятого.
    changed = "\n" + SOURCE.replace("    А = А;", "    А = А;\n    А = А;\n    В = В;")
    module.write_text(changed, encoding="utf-8")
    checked = cli("check")
    assert checked["unchanged"] == len(entries) and checked["added"] == 3
    lsp = Lsp(binary, root, module)
    try:
        lsp.diagnostics([("SelfAssign", 3), ("SelfAssign", 4), (PROTECTED, 6)])
    finally:
        lsp.close()

    # Изменённый фрагмент считается новой диагностикой, прежний — исчезнувшей.
    module.write_text(SOURCE.replace("Б = Б;", "Г = Г;"), encoding="utf-8")
    checked = cli("check")
    assert checked["removed"] == 1 and checked["added"] == 2
    # После исправления ошибочной директивы все четыре принятые записи совпадают.
    module.write_text(SOURCE.replace("// bsl-analyzer:off NoSuchRule", "// Проверено")
                      .replace("    А = А;", "        А = А;"), encoding="utf-8")
    checked = cli("check")
    assert checked["success"] and checked["unchanged"] == len(entries)

    # Вторая защищённая диагностика также остаётся активной.
    module.write_text(SOURCE.replace("off NoSuchRule", "off"), encoding="utf-8")
    checked = cli("check")
    assert [entry["code"] for entry in checked["diagnostics"]] == ["SuppressionWithoutCode"]
    lsp = Lsp(binary, root, module)
    try:
        lsp.diagnostics([("SuppressionWithoutCode", 3)])
    finally:
        lsp.close()
    print("Все проверки пройдены", flush=True)


if __name__ == "__main__":
    executable = str(Path(sys.argv[1]).resolve())
    version = subprocess.check_output([executable, "--version"], text=True).strip()
    assert version == "bsl-analyzer 0.4.7", version
    with tempfile.TemporaryDirectory(prefix="baseline-255-") as directory:
        probe(executable, Path(directory))
