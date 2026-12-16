#!/bin/sh
# pigeon —— 在命令行里推一条 Pigeon 通知，或者跑完一条命令把结果推到手机上。
#
#   pigeon send "标题" "正文"          推一条（只给一个参数时它是正文；正文写 - 就从标准输入读）
#   pigeon run -- make release         跑命令，结束后推「成功 / 失败 · 退出码 · 用时 · 最后 5 行输出」，
#                                      失败的按时效性提醒；pigeon 自己的退出码就是这条命令的退出码
#
# 选项写在 send / run 后面、命令之前：
#   --level passive|active|timeSensitive   --id <同一件事的标识>   --url <点开的链接>   --group <分组>
#   --repeat <分钟>（每隔几分钟再提醒，直到有人点「知道了」）   --status firing|resolved   --sound <铃声>
#   --encrypt（必须加密：没设加密密钥就报错，不发明文）
#   run 另有：--title <标题>（默认是命令本身）  --quiet（成功时静默送达，只有失败才响）
#
# 推送 key：环境变量 PIGEON_KEY，或者文件 ~/.config/pigeon/key 的第一行。写 key、发送令牌（st_ 开头）
# 或整个推送地址都行，在 Pigeon App 的通道设置里复制。key 经标准输入交给 curl，不出现在命令行参数里（别人用 ps 看不到）。
# 自建或测试时用 PIGEON_SERVER 换服务器地址（默认 https://nfo.im）。
#
# 备用入口：官方服务开通了备用入口（同一套服务的另一个域名）时，主地址在请求发出去之前就失败
# （域名解析不了、连不上、TLS 没建立、连接超时）自动换备用入口再发一次；服务端回了 4xx、5xx 不换。
# 自建的服务可以用 PIGEON_SERVER_FALLBACK 指定自己的备用地址（只写到域名）。
#
# 端到端加密：设了通道加密密钥（环境变量 PIGEON_E2E_KEY，或者文件 ~/.config/pigeon/e2e-key 的第一行，
# 在 App 的「通道设置 → 端到端加密」里复制），标题、正文、链接就在这台机器上加密好再发，服务器只经手密文。
# 加密用这台机器上的 node；没有 node 用 python3（要装 cryptography 库）。两样都没有就报错，不会悄悄发明文。
# 加了 --encrypt 却没设密钥，同样报错。
#
# 只用 POSIX sh、curl 和系统自带的命令，不装任何依赖；整个文件就是全部实现，可以逐行审计。

set -u

SERVER=${PIGEON_SERVER:-https://nfo.im}

# 官方国际服务的主地址和备用入口（服务端 src/entrances.ts、pigeon-send.mjs、App 里各写同一个值）。
# 备用入口还没开通时是空的：什么都不换
OFFICIAL_ORIGIN=https://nfo.im
OFFICIAL_BACKUP=

say() { printf 'pigeon：%s\n' "$1" >&2; }
die() { say "$1"; exit "${2:-2}"; }

usage() {
  cat <<'EOF'
用法：
  pigeon send [选项] "标题" "正文"       推一条；只给一个参数时它是正文，正文写 - 就从标准输入读
  pigeon run [选项] -- 命令 参数…        跑命令，结束后把成功或失败推到手机上
选项：
  --level passive|active|timeSensitive  --id <标识>  --url <链接>  --group <分组>  --sound <铃声>
  --repeat <分钟>  --status firing|resolved  --title <标题>（run 用）  --quiet（run 成功时静默送达）
  --encrypt（必须加密，没设加密密钥就报错）
推送 key：环境变量 PIGEON_KEY，或 ~/.config/pigeon/key 的第一行（在 Pigeon App 的通道设置里复制；发送令牌也行）
加密密钥：环境变量 PIGEON_E2E_KEY，或 ~/.config/pigeon/e2e-key 的第一行；设了就自动加密（要 node 或 python3）
EOF
}

# 选项
opt_level=""
opt_id=""
opt_url=""
opt_group=""
opt_repeat=""
opt_status=""
opt_title=""
opt_quiet=""
opt_sound=""
opt_encrypt=""

# ── 推送 key 与地址 ──────────────────────────────────────────────────

# 读出推送 key（或整个推送地址）。PIGEON_KEY 优先，其次配置文件
read_key() {
  key=${PIGEON_KEY:-}
  if [ -z "$key" ]; then
    file="${XDG_CONFIG_HOME:-$HOME/.config}/pigeon/key"
    if [ -r "$file" ]; then
      key=$(sed -n '1p' "$file" | tr -d ' \t\r\n')
    fi
  fi
  [ -n "$key" ] || die "没有推送 key：设环境变量 PIGEON_KEY，或者写进 ~/.config/pigeon/key（在 Pigeon App 的通道设置里复制）"
}

# ── curl 配置 ────────────────────────────────────────────────────────
# 所有参数（地址、key、内容）写成 curl 的配置从标准输入交给它：命令行参数谁都能用 ps 看到

# 一个值写进 curl 配置的双引号里：反斜杠、双引号转义，换行写成 \n，制表符写成 \t，回车去掉
quote() {
  printf '%s' "$1" | tr -d '\r' | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e "s/$(printf '\t')/\\\\t/g" |
    awk 'NR > 1 { printf "%s", "\\n" } { printf "%s", $0 }'
}

# 一行 data-urlencode 配置：field 名、值。值为空不写
field() {
  [ -n "$2" ] || return 0
  printf 'data-urlencode = "%s=%s"\n' "$1" "$(quote "$2")"
}

# 发出去：$1 标题、$2 正文，另加各个选项。成功返回 0；失败打印服务器给的原因、返回 1
deliver() {
  command -v curl >/dev/null 2>&1 || die "需要 curl：请先安装 curl"
  read_key
  case $key in
    http://* | https://*)
      target="$key"
      auth=""
      ;;
    *)
      case $key in
        *[!A-Za-z0-9_-]*) die "推送 key 里有不该有的字符：请从 Pigeon App 的通道设置里原样复制" ;;
      esac
      # 43 位以上的是通道加密密钥（pigeon-send.mjs 读的也是 PIGEON_KEY），不是推送 key。别把它发给服务器。
      # 发送令牌（st_ 加 43 位）也够长，但它本来就是推送用的，照发
      case $key in
        st_*) ;;
        *)
          if [ "${#key}" -ge 43 ]; then
            die "PIGEON_KEY 看起来是通道加密密钥，不是推送 key：推送 key 在推送地址里 ${SERVER#*://}/ 后面那一段；加密密钥请放进 PIGEON_E2E_KEY"
          fi
          ;;
      esac
      target="${SERVER%/}/"
      auth="$key"
      ;;
  esac

  # 设了加密密钥：标题、正文、链接先在这台机器上加密，下面只发密文
  sealed=""
  read_e2e_key
  if [ -n "$e2e" ]; then
    sealed=$(seal "$1" "$2" "$opt_url") || exit 2
  elif [ -n "$opt_encrypt" ]; then
    die "加了 --encrypt，但没有加密密钥：设环境变量 PIGEON_E2E_KEY，或者写进 ~/.config/pigeon/e2e-key（在 App 的「通道设置 → 端到端加密」里复制）"
  fi

  find_fallback "$target"
  if [ -z "$fallback" ]; then
    out=$(curl_config "$target" "$1" "$2" | curl --config - 2>&1)
  else
    # 有备用入口：主地址先只试一次，curl 自己不重试。curl 重试时只报最后一次的用时 —— 前一次已经发出去、
    # 等回应超时，后一次连接超时，看上去就成了「没发出去」，再换备用入口就把同一条推了两遍；连不上时也不必先白等三轮
    out=$(curl_config "$target" "$1" "$2" 0 | curl --config - 2>&1)
    rc=$?
    if not_sent "$rc" "$out"; then
      # 主地址在请求发出去之前就失败了：换备用入口再发一次（照常重试）。连上了才出错的不换，免得同一条推两遍
      fallback_host=${fallback#*://}
      say "主地址连不上，换备用入口 ${fallback_host%%/*} 再发一次"
      out=$(curl_config "$fallback" "$1" "$2" | curl --config - 2>&1)
    elif transient "$rc" "$out"; then
      # 主地址回了 408、429、5xx，或者发出去之后等回应超时：和没有备用入口时一样在主地址上再试两次，不换入口
      sleep 1
      out=$(curl_config "$target" "$1" "$2" 1 | curl --config - 2>&1)
    fi
  fi
  code=$(printf '%s\n' "$out" | tail -n 1 | cut -d ' ' -f 1)
  case $code in
    2??) return 0 ;;
  esac
  reason=$(printf '%s\n' "$out" | sed -n 's/.*"message":"\([^"]*\)".*/\1/p' | head -n 1)
  [ -n "$reason" ] || reason=$(printf '%s\n' "$out" | sed '$d' | head -n 3)
  say "推送失败（HTTP ${code:-?}）：${reason:-没有回应}"
  return 1
}

# curl 的配置：$1 地址、$2 标题、$3 正文、$4 curl 自己重试几次（不写是 2），另加各个选项（deliver 里定好的 auth、sealed）。
# 最后一行写出「状态码 开始传输前用了几秒」：没连上时后者是 0，用来分辨是不是连接超时（见 not_sent）
curl_config() {
  printf 'url = "%s"\n' "$(quote "$1")"
  [ -z "$auth" ] || printf 'header = "Authorization: Bearer %s"\n' "$auth"
  printf 'header = "User-Agent: pigeon.sh/1"\n'
  if [ -n "$sealed" ]; then
    field ciphertext "$(printf '%s\n' "$sealed" | sed -n '1p')"
    field iv "$(printf '%s\n' "$sealed" | sed -n '2p')"
  else
    field title "$2"
    field body "$3"
    field url "$opt_url"
  fi
  field level "$opt_level"
  field id "$opt_id"
  field group "$opt_group"
  field sound "$opt_sound"
  field repeat "$opt_repeat"
  field status "$opt_status"
  printf 'silent\nshow-error\nconnect-timeout = 10\nmax-time = 20\nretry = %s\n' "${4:-2}"
  printf 'write-out = "\\n%%{http_code} %%{time_pretransfer}"\n'
}

# ── 备用入口 ─────────────────────────────────────────────────────────

# 推送地址（$1）在备用入口上的那一份，放进 fallback：只换开头的来源，路径照旧。
# PIGEON_SERVER_FALLBACK 指定了就用它（自建、测试用）；没指定的只有官方主地址才有。都没有时 fallback 为空
find_fallback() {
  fallback=""
  fb_rest=${1#*://}
  fb_origin="${1%%://*}://${fb_rest%%/*}"
  fb_path=${fb_rest#"${fb_rest%%/*}"}
  fb_base=${PIGEON_SERVER_FALLBACK:-}
  if [ -z "$fb_base" ] && [ "$fb_origin" = "$OFFICIAL_ORIGIN" ]; then fb_base=$OFFICIAL_BACKUP; fi
  [ -n "$fb_base" ] || return 0
  fb_base=${fb_base%/}
  # 推送 key 会随请求发出去：备用地址也只走 https（本机测试除外）
  case $fb_base in
    https://* | http://127.0.0.1 | http://127.0.0.1:* | http://localhost | http://localhost:*) ;;
    *) die "PIGEON_SERVER_FALLBACK 要用 https（只写到域名）：推送 key 会随请求发出去" ;;
  esac
  [ "$fb_base" != "$fb_origin" ] || return 0
  fallback="$fb_base$fb_path"
}

# curl 的退出码（$1）和输出（$2）说明请求没发出去：域名解析不了（6）、连不上（7）、TLS 没建立（35）、证书不对（51、60），
# 或者连接超时（28，且开始传输前的用时是 0）。等回应时超时、连上以后才断的不算：服务端可能已经收下了
not_sent() {
  case $1 in
    6 | 7 | 35 | 51 | 60) return 0 ;;
    28)
      pretransfer=$(printf '%s\n' "$2" | tail -n 1 | cut -d ' ' -f 2)
      case $pretransfer in
        *[1-9]*) return 1 ;;
        *) return 0 ;;
      esac
      ;;
  esac
  return 1
}

# curl 的 --retry 自己会重试的那几种：超时（28），或者 HTTP 408、429、500、502、503、504。
# $1 退出码，$2 输出（最后一行是「状态码 用时」）
transient() {
  [ "$1" = 28 ] && return 0
  case $(printf '%s\n' "$2" | tail -n 1 | cut -d ' ' -f 1) in
    408 | 429 | 500 | 502 | 503 | 504) return 0 ;;
  esac
  return 1
}

# ── 端到端加密 ───────────────────────────────────────────────────────

# 读出通道加密密钥：PIGEON_E2E_KEY 优先，其次配置文件。没有就是空（发明文）
read_e2e_key() {
  e2e=${PIGEON_E2E_KEY:-}
  if [ -z "$e2e" ]; then
    file="${XDG_CONFIG_HOME:-$HOME/.config}/pigeon/e2e-key"
    if [ -r "$file" ]; then
      e2e=$(sed -n '1p' "$file" | tr -d ' \t\r\n')
    fi
  fi
}

# 加密用的 Node 程序：和 pigeon-send.mjs 同一种格式（AES-256-GCM，12 字节随机 nonce，密文后接 16 字节标签）。
# 正文从标准输入读，标题、链接、密钥从环境变量读：都不出现在命令行参数里。
# 推送最多 4KB、密文没法截短：明文 JSON 超过 1900 字节就截短正文，免得服务端整条拒收
SEAL_NODE='
const c = require("crypto");
const s = (process.env.PIGEON_E2E_KEY || "").trim().replace(/-/g, "+").replace(/_/g, "/");
const k = Buffer.from(s + "=".repeat((4 - (s.length % 4)) % 4), "base64");
if (k.length !== 32) { console.error("pigeon：加密密钥应为 32 字节，请从 App 的「端到端加密」里原样复制"); process.exit(3); }
const o = {};
if (process.env.PIGEON_T) o.title = process.env.PIGEON_T;
let body = require("fs").readFileSync(0, "utf8");
if (process.env.PIGEON_U) o.url = process.env.PIGEON_U;
const chars = Array.from(body);
let keep = chars.length;
const fit = () => { if (body) o.body = body; return Buffer.byteLength(JSON.stringify(o)); };
while (fit() > 1900 && keep > 0) { keep = Math.floor(keep * 0.9); body = chars.slice(0, keep).join("") + "…（已截断）"; }
const iv = c.randomBytes(12);
const x = c.createCipheriv("aes-256-gcm", k, iv);
const ct = Buffer.concat([x.update(JSON.stringify(o), "utf8"), x.final(), x.getAuthTag()]);
process.stdout.write(ct.toString("base64") + "\n" + iv.toString("base64") + "\n");
'

# 没有 node 时的 Python 版，同一种格式。要 cryptography 库（很多发行版和 NAS 自带）
SEAL_PYTHON='
import base64, json, os, sys
try:
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
except ImportError:
    sys.stderr.write("pigeon：python3 缺少 cryptography 库：pip3 install cryptography，或者装上 Node.js\n")
    sys.exit(4)
s = os.environ.get("PIGEON_E2E_KEY", "").strip().replace("-", "+").replace("_", "/")
try:
    k = base64.b64decode(s + "=" * ((4 - len(s) % 4) % 4))
except Exception:
    k = b""
if len(k) != 32:
    sys.stderr.write("pigeon：加密密钥应为 32 字节，请从 App 的「端到端加密」里原样复制\n")
    sys.exit(3)
o = {}
if os.environ.get("PIGEON_T"):
    o["title"] = os.environ["PIGEON_T"]
body = sys.stdin.buffer.read().decode("utf-8", "replace")
if os.environ.get("PIGEON_U"):
    o["url"] = os.environ["PIGEON_U"]
full = body
keep = len(full)
def size():
    if body:
        o["body"] = body
    return len(json.dumps(o, ensure_ascii=False).encode("utf-8"))
while size() > 1900 and keep > 0:
    keep = keep * 9 // 10
    body = full[:keep] + "…（已截断）"
iv = os.urandom(12)
ct = AESGCM(k).encrypt(iv, json.dumps(o, ensure_ascii=False).encode("utf-8"), None)
print(base64.b64encode(ct).decode())
print(base64.b64encode(iv).decode())
'

# 加密标题（$1）、正文（$2）、链接（$3），输出两行：密文、nonce（都是 base64）
seal() {
  if command -v node >/dev/null 2>&1; then
    printf '%s' "$2" | PIGEON_E2E_KEY="$e2e" PIGEON_T="$1" PIGEON_U="$3" node -e "$SEAL_NODE"
  elif command -v python3 >/dev/null 2>&1; then
    printf '%s' "$2" | PIGEON_E2E_KEY="$e2e" PIGEON_T="$1" PIGEON_U="$3" python3 -c "$SEAL_PYTHON"
  else
    say "设了加密密钥，但这台机器上没有 node 也没有 python3，加密不了。没有发出去（不会悄悄发明文）"
    return 1
  fi
}

# ── 选项 ─────────────────────────────────────────────────────────────

# 解析选项，剩下的参数留给调用方。选项后面少了值、不认识的选项：报错退出（退出码 2）
parse_options() {
  consumed=0
  while [ $# -gt 0 ]; do
    case $1 in
      --level | --id | --url | --group | --repeat | --status | --title | --sound)
        [ $# -ge 2 ] || die "$1 后面少了值"
        case $1 in
          --level) opt_level=$2 ;;
          --id) opt_id=$2 ;;
          --url) opt_url=$2 ;;
          --group) opt_group=$2 ;;
          --repeat) opt_repeat=$2 ;;
          --status) opt_status=$2 ;;
          --title) opt_title=$2 ;;
          --sound) opt_sound=$2 ;;
        esac
        shift 2
        consumed=$((consumed + 2))
        ;;
      --quiet)
        opt_quiet=1
        shift
        consumed=$((consumed + 1))
        ;;
      --encrypt)
        opt_encrypt=1
        shift
        consumed=$((consumed + 1))
        ;;
      --)
        consumed=$((consumed + 1))
        return 0
        ;;
      -h | --help)
        usage
        exit 0
        ;;
      --*) die "不认识的选项 $1（pigeon --help 看用法）" ;;
      *) return 0 ;;
    esac
  done
}

# ── send ─────────────────────────────────────────────────────────────

cmd_send() {
  parse_options "$@"
  shift "$consumed"
  case $# in
    1) title="" body=$1 ;;
    2) title=$1 body=$2 ;;
    *) die "send 要一个或两个参数：pigeon send \"标题\" \"正文\"（值里有空格时加引号）" ;;
  esac
  # 正文写 - ：从标准输入读（比如 df -h | pigeon send "磁盘" -）
  [ "$body" != "-" ] || body=$(cat)
  [ -n "$title$body" ] || die "没有内容可推"
  deliver "$title" "$body" || exit 1
}

# ── run ──────────────────────────────────────────────────────────────

# 秒 → 「45 秒」「3 分 12 秒」「1 小时 2 分」
duration() {
  s=$1
  if [ "$s" -lt 60 ]; then
    printf '%s 秒' "$s"
  elif [ "$s" -lt 3600 ]; then
    printf '%s 分 %s 秒' $((s / 60)) $((s % 60))
  else
    printf '%s 小时 %s 分' $((s / 3600)) $((s % 3600 / 60))
  fi
}

cmd_run() {
  parse_options "$@"
  shift "$consumed"
  [ $# -gt 0 ] || die "run 后面要跟命令：pigeon run -- make release"
  read_key

  log=$(mktemp "${TMPDIR:-/tmp}/pigeon.XXXXXX") || die "建不了临时文件"
  trap 'rm -f "$log" "$log.rc"' EXIT
  # Ctrl-C 先交给命令去处理；pigeon 自己不退，等它停下来把「中断了」推出去
  interrupted=""
  trap 'interrupted=1' INT TERM

  start=$(date +%s)
  # 标准输出和标准错误并在一起，照常显示在终端上，同时记下来取最后几行
  { "$@" 2>&1; echo $? >"$log.rc"; } | tee "$log"
  end=$(date +%s)
  rc=$(cat "$log.rc" 2>/dev/null)
  if [ -z "$rc" ]; then
    # 命令被信号打断，没来得及写下退出码
    if [ -n "$interrupted" ]; then rc=130; else rc=1; fi
  fi
  trap - INT TERM

  esc=$(printf '\033')
  cr=$(printf '\r')
  # 最后 5 行：去掉终端颜色、进度条的回车覆盖，太长的只留结尾
  tail_lines=$(tail -n 5 "$log" | sed -e "s/${esc}\[[0-9;?]*[A-Za-z]//g" -e "s/.*${cr}//" | tail -c 2000)

  what=${opt_title:-$*}
  host=$(hostname 2>/dev/null || uname -n)
  elapsed=$(duration $((end - start)))
  if [ "$rc" -eq 0 ]; then
    title="✅ 成功 · $what"
    [ -n "$opt_level" ] || { [ -z "$opt_quiet" ] || opt_level=passive; }
    [ -z "$opt_id" ] || [ -n "$opt_status" ] || opt_status=resolved
  else
    if [ "$rc" -eq 130 ] && [ -n "$interrupted" ]; then
      title="⏹ 中断 · $what"
    else
      title="❌ 失败 · $what"
    fi
    [ -n "$opt_level" ] || opt_level=timeSensitive
    [ -z "$opt_id" ] || [ -n "$opt_status" ] || opt_status=firing
  fi
  body="退出码 $rc · 用时 $elapsed · $host"
  if [ -n "$tail_lines" ]; then
    body="$body
最后 5 行：
$tail_lines"
  fi
  deliver "$title" "$body" || say "命令已跑完（退出码 $rc），但通知没推出去"
  exit "$rc"
}

# ── 入口 ─────────────────────────────────────────────────────────────

[ $# -gt 0 ] || { usage >&2; exit 2; }
sub=$1
shift
case $sub in
  send) cmd_send "$@" ;;
  run) cmd_run "$@" ;;
  -h | --help | help) usage ;;
  *) die "不认识的子命令 $sub：用 pigeon send 或 pigeon run（pigeon --help 看用法）" ;;
esac
