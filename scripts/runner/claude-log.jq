# Formats a Claude worker's journal for its Orca pane. Input: raw lines of
# `journalctl -o json` for a unit running `claude -p --output-format
# stream-json --verbose`; run as `jq -nrR --unbuffered -f claude-log.jq`.
# Output: time-stamped, colored, one line per step. Formatting is local; the
# model never sees it. systemd noise is hidden except a failed unit.
def esc($c): "\u001b[\($c)m";
def dim: esc("2") + . + esc("0");
def cyan: esc("36") + . + esc("0");
def red: esc("31") + . + esc("0");
def green: esc("32") + . + esc("0");
def bold: esc("1") + . + esc("0");
def clip($n): if length > $n then .[0:$n] + "…" else . end;
def oneline: gsub("\\s+"; " ") | sub("^ "; "");
def pad: "         ";
def short($cwd): if $cwd == null then . elif . == $cwd then "." elif startswith($cwd + "/") then .[($cwd | length) + 1:] else . end;
def text_of: if type == "string" then . elif type == "array" then map(.text? // empty) | join("\n") else tostring end;
def lines_of: split("\n") | map(select(test("\\S")));
def icon: {Read: "📖", Edit: "✏️ ", MultiEdit: "✏️ ", Write: "✏️ ", NotebookEdit: "✏️ ", Grep: "🔍", Glob: "🔍",
  Bash: "▶", WebFetch: "🌐", WebSearch: "🌐", Task: "🤖", Agent: "🤖", TodoWrite: "📋", TaskCreate: "📋", TaskUpdate: "📋", ToolSearch: "🧰"}[.] // "•";

def tool_line($cwd):
  (.input // {}) as $in
  | if .name == "TodoWrite" then
      ($in.todos // []) as $t
      | "план: \($t | length) задач, готово \($t | map(select(.status == "completed")) | length)"
        + (($t | map(select(.status == "in_progress"))[0].activeForm) as $a | if $a then " · сейчас: \($a)" else "" end)
    elif .name == "TaskCreate" then "задача: \($in.subject // $in.description // "" | oneline | clip(150))"
    elif .name == "TaskUpdate" then "задача #\($in.taskId // "?") → \({pending: "ждёт", in_progress: "в работе", completed: "готово", deleted: "удалена"}[$in.status // ""] // ($in.status // "изменена"))"
    elif .name == "ToolSearch" then "загрузка инструментов: \($in.query // "" | sub("^select:"; ""))"
    elif .name == "Bash" then ($in.command // "" | oneline | clip(200))
    else (($in.file_path // $in.notebook_path // $in.path) | if . then short($cwd) else null end)
      as $p
      | [$p, ($in.pattern // $in.url // $in.query // $in.description // $in.prompt | if . then oneline | clip(120) else null end)]
      | map(select(. != null)) | if length == 0 then ($in | tojson | clip(120)) else join("  ") end
    end;

def result_line($name):
  (.content | text_of) as $t | ($t | lines_of) as $l
  | if .is_error then "✗ " + ($t | oneline | clip(200)) | red
    elif $name == "Read" then "← \($l | length) стр." | dim
    elif ($name == "Grep" or $name == "Glob") then "← найдено: \($l | length)" | dim
    elif ($l | length) == 0 then "← (пусто)" | dim
    elif ($l | length) == 1 then "← " + ($l[0] | clip(160)) | dim
    else "← " + ($l[0] | clip(120)) + " … (\($l | length) стр.)" | dim end;

def stamp: (.__REALTIME_TIMESTAMP | tonumber / 1000000 | localtime | strftime("%H:%M:%S"));
def body: (.MESSAGE | if type == "array" then implode else . // "" end);

foreach (inputs | try fromjson catch null | select(. != null)) as $e (
  {cwd: null, tools: {}, out: []};
  .out = [] | . as $s
  | ($e | stamp) as $ts | ($e | body) as $msg
  | if ($e._TRANSPORT // "") != "stdout" then
      if $msg | test("Failed with result") then .out = ["\($ts | dim) " + ("✗ юнит упал: " + $msg | red)] else . end
    else
      (try ($msg | fromjson) catch null) as $ev
      | if $ev == null then
          .out = ["\($ts | dim) " + (if ($msg | startswith("{")) or ($msg | length) > 2000 then "… длинное событие пропущено" else $msg | clip(300) end | dim)]
        elif $ev.type == "system" and $ev.subtype == "init" then
          .cwd = $ev.cwd
          | .out = ["", "\($ts | dim) " + ("● старт: \($ev.model)" | bold) + (" · \($ev.cwd // "")" | dim)]
        elif $ev.type == "assistant" then
          reduce ($ev.message.content[]?) as $c (.;
            if $c.type == "text" and ($c.text | test("\\S")) then
              ($c.text | split("\n")) as $tl
              | .out += ["", "\($ts | dim) \($tl[0])"] + ($tl[1:] | map(pad + .))
            elif $c.type == "tool_use" then
              .tools[$c.id] = $c.name
              | .out += ["\($ts | dim) " + ("\($c.name | icon) " + (if ($c.name | icon) == "•" then "\($c.name) " else "" end) + ($c | tool_line($s.cwd)) | cyan)]
            else . end)
        elif $ev.type == "user" then
          reduce ($ev.message.content[]? | select(type == "object" and .type == "tool_result")) as $r (.;
            .out += [pad + ($r | result_line($s.tools[$r.tool_use_id] // ""))])
        elif $ev.type == "result" then
          .out = ["", "\($ts | dim) "
            + (if $ev.is_error or $ev.subtype != "success" then "✗ \($ev.subtype)" | red
               else "✔ готово · ходов: \($ev.num_turns) · $\($ev.total_cost_usd * 100 | round / 100) · \(($ev.duration_ms // 0) / 1000 | round) с" | green end), ""]
        else . end
    end;
  .out[]
)
