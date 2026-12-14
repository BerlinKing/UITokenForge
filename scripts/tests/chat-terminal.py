"""Opt-in paid DeepSeek smoke test. Uses the public fixture and an isolated home."""
import errno
import json
import os
from pathlib import Path
import pty
import re
import select
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[2]
ENDPOINT = "https://api.deepseek.com/chat/completions"
CASES = [
    ("开始了吗", ["只读会话已启动"]),
    ("帮我理解这个产品，梳理页面、模块、功能、交互状态和设计意图。", [
        "2 个候选页面", "Save", "dynamic-class", "设计意图", "尚未在浏览器验证"]),
    ("请继续阅读页面和组件源码，用中文总结，不要直接输出 JSON。", [
        "apps/desk", "apps/settings", "Button.tsx", "无法确认"]),
    ("保存按钮的文字颜色来自哪里？", ["--color-action", "#5144e9", "#aca5ff", "被覆盖"]),
    ("这个 Token 可以删除吗？", ["保留", "2 条静态引用路径", "apps/desk", "apps/settings"]),
    ("调查主题和样式约定", ["4 个颜色 Token", ".dark", "tokens.css"]),
    ("分析设计系统，哪些颜色浅色相同但深色不同？", ["设计系统", "--color-panel", "--color-overlay", "#222222", "#333333"]),
]
ERRORS = re.compile(r'拒绝|已停止|调查上限|未收到|无法识别|未给出有效|没有可核查|未执行|无法读取|\{"|\bF[0-9a-f]{18}\b')


def read_turn(fd, consent=False):
    deadline = time.monotonic() + 80
    raw = b""
    while time.monotonic() < deadline:
        if not select.select([fd], [], [], 1)[0]:
            continue
        data = os.read(fd, 65536)
        if not data:
            break
        raw += data
        text = re.sub(r"\x1b\[[0-9;]*[a-zA-Z]", "", raw.decode(errors="replace"))
        if consent and "输入 yes 授权" in text:
            if ENDPOINT not in text or str((ROOT / "scripts/tests/fixtures/agent").resolve()) not in text:
                raise RuntimeError("unexpected source scope")
            os.write(fd, b"yes\n")
            raw = b""
            consent = False
            continue
        if "其他输入拒绝" in text:
            raise RuntimeError("unexpected snippet request, no consent granted")
        if text.rstrip().endswith("govern-ui ›"):
            return text.rsplit("govern-ui ›", 1)[0].strip()
    raise RuntimeError("terminal did not return to the prompt")


def run(home):
    if sys.argv[1:] not in (["--live"], ["--live", "--source-fixture"]) or os.getenv("GOVERN_UI_COMPAT_KEY_ENDPOINT") != ENDPOINT:
        sys.exit("Requires --live and a DeepSeek-bound GOVERN_UI_COMPAT_KEY_ENDPOINT")
    env = dict(HOME=home, PATH=os.environ["PATH"], TERM="dumb", LANG="en_US.UTF-8",
               GOVERN_UI_COMPAT_KEY=os.environ["GOVERN_UI_COMPAT_KEY"],
               GOVERN_UI_COMPAT_URL="https://api.deepseek.com",
               GOVERN_UI_COMPAT_KEY_ENDPOINT=ENDPOINT, GOVERN_UI_COMPAT_MODEL="deepseek-flash")
    master, slave = pty.openpty()
    try:
        process = subprocess.Popen(
            ["node", "dist/cli.js", "chat", "--allow-network", "--provider", "compatible",
             "--project", "scripts/tests/fixtures/agent"],
            cwd=ROOT, env=env, stdin=slave, stdout=slave, stderr=slave)
    finally:
        os.close(slave)
    try:
        read_turn(master)
        failures = []
        cases = CASES
        if "--source-fixture" in sys.argv:
            cases = [
                ("/source", ["已开启只读源码调查"]),
                ("请阅读页面与组件源码，简述按钮用途、交互状态和设计意图。", ["源码分析", "Button.tsx:", "Save"]),
                ("/revoke", ["已撤销源码外发"]),
                ("/status", ["当前为匿名调查"]),
            ]
        for i, (question, expected) in enumerate(cases, 1):
            os.write(master, (question + "\n").encode())
            answer = read_turn(master, consent=question == "/source").removeprefix(question).strip()
            if ERRORS.search(answer) or any(part not in answer for part in expected):
                failures.append(i)
            print("case", i, "failed" if i in failures else "passed", flush=True)
        os.write(master, b"/usage\n")
        usage = json.loads(read_turn(master).splitlines()[-1])
        print("tokens", usage["input"], usage["output"], "estimated", usage["estimated"])
        os.write(master, b"/exit\n")
        # Drain the terminal echo. macOS can block closing the slave until
        # the master reads its pending output. Linux reports EIO at EOF.
        deadline = time.monotonic() + 10
        while process.poll() is None and time.monotonic() < deadline:
            if select.select([master], [], [], 0.2)[0]:
                try:
                    if not os.read(master, 65536):
                        break
                except OSError as exc:
                    if exc.errno != errno.EIO:
                        raise
                    break
        if process.wait(timeout=1) or failures:
            sys.exit(f"terminal acceptance failed, cases {failures}")
    finally:
        if process.poll() is None:
            process.kill()
            process.wait()
        os.close(master)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as isolated_home:
        run(isolated_home)
