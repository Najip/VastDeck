"""Checks VastDeck's Open WebUI filter (src-tauri/addons/vastdeck_trim_tools.py) by itself.
Run: python3 tests/addons/test_trim.py   (needs pydantic)"""
import copy, importlib.util, os, sys

here = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("trim", os.path.join(here, "..", "..", "src-tauri", "addons", "vastdeck_trim_tools.py"))
trim = importlib.util.module_from_spec(spec); spec.loader.exec_module(trim)

fails = 0
def ok(c, what):
    global fails
    print(("   ok  " if c else " FAIL  ") + what)
    fails += 0 if c else 1

f = trim.Filter()
long = "A" * 5000 + "MIDDLE" + "Z" * 5000
def chat():
    return {"model": "m", "messages": [
        {"role": "system", "content": long},
        {"role": "user", "content": long},
        {"role": "assistant", "content": "", "tool_calls": [{"id": "1"}]},
        {"role": "tool", "tool_call_id": "1", "content": long},
        {"role": "tool", "tool_call_id": "2", "content": [{"type": "input_text", "text": long}, {"type": "input_image", "image_url": "data:x"}]},
        {"role": "assistant", "content": long},
        {"role": "tool", "tool_call_id": "3", "content": long},
        {"role": "tool", "tool_call_id": "4", "content": "short"},
        {"role": "user", "content": "next"}]}

b = f.inlet(chat()); m = b["messages"]
ok(m[0]["content"] == long and m[1]["content"] == long and m[5]["content"] == long, "only tool results are touched")
ok(m[6]["content"] == long and m[7]["content"] == "short", "the two newest tool results stay whole")
t = m[3]["content"]
ok(len(t) < 1700 and t.startswith("A" * 1050) and t.endswith("Z" * 450) and "MIDDLE" not in t and "VastDeck trimmed 8506 characters" in t, "an older result keeps its start and end: %d characters" % len(t))
p = m[4]["content"]
ok(len(p[0]["text"]) < 1700 and p[1] == {"type": "input_image", "image_url": "data:x"}, "text parts are cut, pictures stay")
ok(f.inlet(copy.deepcopy(b)) == b, "a second pass changes nothing")
f.valves = f.Valves(keep_recent=0, old_max_chars=100, max_chars=0)
ok(all(len(x["content"]) < 300 for x in f.inlet(chat())["messages"] if x["role"] == "tool" and isinstance(x["content"], str) and x["content"] != "short"), "keep_recent 0 cuts them all")
f.valves = f.Valves(keep_recent=2, old_max_chars=0, max_chars=1000)
m = f.inlet(chat())["messages"]
ok(m[3]["content"] == long and len(m[6]["content"]) < 1200, "old_max_chars 0 leaves old ones; max_chars cuts the newest")
ok(f.inlet({"messages": None}) == {"messages": None} and f.inlet({}) == {}, "odd bodies pass through")
doc = trim.__doc__
ok("title: VastDeck: trim old tool output" in doc and "version: 1.0.0" in doc, "Open WebUI's header is there")
print("\nALL CHECKS PASSED" if not fails else "\n%d FAILED" % fails)
sys.exit(1 if fails else 0)
