// Layer 0 · Negotiator: senses what the owner wants before anything is built. Zero imports (web globals only), so
// a foreground without Git (Outis, Loki, a browser) runs it in memory. Routes X (do it) | R2 (2–3 concrete probes) |
// Y (seal a 定音单: scene, fence, verify) | FAST (assumed); only a fresh, adjacent, wholly affirmative owner turn seals.
// ---- Owner origin: envelopes only machines produce (each observed verbatim in fake "owner" words). ----
const OWNER_ROLES = new Set(['owner', 'user', 'human']);
export const ENVELOPE_RULES = [
  ['paseo-agent-envelope', /<paseo-(?:message|system)\b/i],
  ['system-message-envelope', /<SYSTEM_MESSAGE>/],
  ['orca-worker-prompt', /You are working inside Orca, a multi-agent IDE\.\s+You are a dispatched worker/],
  ['orca-terminal-mail', /^\s*─{2,} From: TERM_[0-9A-Fa-f-]+ \(term_/m],
  ['self-loop-child-prompt', /self-loop call R-[\w.-]+\s*·\s*nonce\b/],
  ['machine-role-tag', /<\/?(?:system|assistant|agent|subagent|developer)(?=[\s>/])[^<>]*>/i],
];
export function isAuthenticOwnerInput(rawText, meta = {}) {
  const text = typeof rawText === 'string' ? rawText : '';
  // Harness-injected reminder blocks are not the owner's words; drop them from the clean text.
  const cleanText = text.replace(/\r\n?/g, '\n').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  if (meta?.isSubagent === true) return { ok: false, reason: 'subagent-origin', cleanText };
  if (meta?.role != null && !OWNER_ROLES.has(String(meta.role).toLowerCase())) return { ok: false, reason: 'non-owner-role', cleanText };
  const envelope = ENVELOPE_RULES.find(([, pattern]) => pattern.test(text));
  if (envelope) return { ok: false, reason: envelope[0], cleanText };
  if (cleanText === '') return { ok: false, reason: 'empty-input', cleanText };
  return { ok: true, cleanText };
}
// ---- Digest: SHA-256 in plain JS (TextEncoder only), so a charter binds the same bytes everywhere. ----
const PRIMES = [];
for (let n = 2; PRIMES.length < 64; n++) if (PRIMES.every((p) => n % p)) PRIMES.push(n);
const [H0, K] = [PRIMES.slice(0, 8).map((p) => Math.floor((Math.sqrt(p) % 1) * 2 ** 32) >>> 0), PRIMES.map((p) => Math.floor((Math.cbrt(p) % 1) * 2 ** 32) >>> 0)];
const rotr = (x, n) => (x >>> n) | (x << (32 - n));
export function sha256Hex(input) {
  const bytes = input instanceof Uint8Array ? input : new TextEncoder().encode(String(input));
  const padded = new Uint8Array(((bytes.length + 9 + 63) >> 6) << 6);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bytes.length / 2 ** 29));
  view.setUint32(padded.length - 4, (bytes.length * 8) >>> 0);
  const [h, w] = [Uint32Array.from(H0), new Uint32Array(64)];
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      w[i] = (w[i - 16] + (rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)) + w[i - 7] + (rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10))) | 0;
    }
    let [a, b, c, d, e, f, g, k] = h;
    for (let i = 0; i < 64; i++) {
      const t1 = (k + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      k = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    [a, b, c, d, e, f, g, k].forEach((v, i) => { h[i] = (h[i] + v) >>> 0; });
  }
  return [...h].map((x) => x.toString(16).padStart(8, '0')).join('');
}
const canonical = (value) => (Array.isArray(value) ? `[${value.map(canonical).join(',')}]` : value && typeof value === 'object'
  ? `{${Object.keys(value).filter((k) => value[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}` : JSON.stringify(value ?? null));
/** The exact bytes a host signs for the `host-signed` tier (Ed25519): the challenge shown and the owner's reply to it. */
export const ownerFrame = (challenge, event = {}) => `self-loop/intent/v1\n${canonical({ challenge,
  event: { seq: event.seq ?? null, wordId: event.wordId ?? null, role: event.role ?? 'owner', text: String(event.text ?? '') } })}`;
// ---- ASR homophones heard in real owner sessions: sensing reads the fixed text, `cleanText` stays verbatim. ----
const ASR_HOMOPHONES = [
  [/对其(?=(?:人|需求|目标|意图|方案))/g, '对齐'], [/是涵/g, '内涵'], [/老板的(?:行道|信道)的比特币/g, '老板信道的比特率'],
  [/体感外/g, '体感Y'], [/开城吧/g, '开整吧'], [/面授权推/g, '免授权推'], [/推送把/g, '推送吧'],
];
export const normalizeAsrText = (rawText) => ASR_HOMOPHONES.reduce((text, [re, to]) => text.replace(re, to), String(rawText ?? ''));
// ---- Lexicon. Every rule is a regex over the owner's words: deterministic, auditable, cheap. ----
const STRONG_ANCHORS = [
  ['path', /(?<![\w./@*-])((?:\.{0,2}\/)?(?:[\w@.*-]+\/)+[\w@.*-]+|[\w-]+\.(?:m?js|cjs|ts|tsx|jsx|json|md|py|go|rs|sh|ya?ml|toml|sql|css|html|txt|lock|svg|png))(?![\w/@*-])/g],
  ['line', /第\s*\d+\s*行|\bline\s*\d+\b|\bL\d{1,5}\b/gi],
  ['flag', /(?:^|[\s(（"'`])(--?[a-zA-Z][\w-]+(?:=\S+)?)/g],
  ['version', /\bv?\d+\.\d+(?:\.\d+)?(?:-[\w.]+)?\b/g],
  ['sha', /\b[0-9a-f]{7,40}\b/g],
  ['quoted', /["“「『`]([^"”」』`\n]{2,80})["”」』`]/g],
  ['ident', /\b(?:[a-z]+[A-Z][A-Za-z0-9]*|[a-z]+_[a-z0-9_]+|[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+|[A-Za-z]\w*\.[a-z]\w*)\b/g],
  ['ref', /(?<![\w#])(#\d+|#[0-9a-f]{6})\b/g],
  ['url', /https?:\/\/[^\s)）]+/g],
  ['command', /\b(?:npm|node|git|pnpm|yarn|npx|self-loop|warp|cargo|pytest)\s+[a-z][\w:-]*/g],
];
const WEAK_ANCHOR = /\d+(?:\.\d+)?\s*(?:ms|s|秒|毫秒|分钟|min|%|px|行|个|条|次|mb|kb|gb|倍|x)?/gi;
// Dark zones: what the words leave open. `taste` is peeled with A/B micro-samples, the rest with a
// bad-case dilemma. A weight is how much a wrong guess costs, not how likely one is.
const DARK_ZONES = [
  ['taste', 'taste', 0.6, /体验|界面|好看|难看|丑|美观|顺手|舒服|手感|感觉不|风格|调性|文案|措辞|语气|口吻|配色|颜色|排版|布局|交互|动效|高级感|质感|太烂了|不吸引人|宣传|仪式感|\bUX\b|\bUI\b|look(?:s)?\s+(?:and|&)\s+feel|\bvibe\b|\bcopy(?:writing)?\b|\btone\b|\bpolish(?:ed)?\b|\bprett(?:y|ier)\b|\bugly\b|\bsleek\b/i],
  ['quality', 'logic', 0.5, /更好|好用|难用|优雅|干净|整洁|靠谱|专业|规范点|合理|完善|优化|改进|改善|提升|升级一下|打磨|太累|好累|很乱|有点乱|太乱|杂乱|别扭|不顺|好懂|易懂|直观|人话|吸引人|高级|大气|清爽|production-ready|enterprise-grade|\bclunky\b|\bmessy\b|\bconfusing\b|\bintuitive\b|\bawkward\b|\bjanky\b|\bmodern\b|\bfriendl(?:y|ier)\b|\bbetter\b|\bimprov(?:e|ing)\b|\bnicer\b|\bclean(?:er)?\s*up\b|\belegant\b|\bproperly\b/i],
  ['perf', 'logic', 0.6, /性能|太慢|很慢|好慢|卡顿|卡死|好卡|卡住|卡人|快一点|快点|更快|提速|加速|延迟|\bfaster\b|\bslow(?:er)?\b|\bperf(?:ormance)?\b|\blatency\b|\bsnappy\b|\blaggy\b/i],
  ['reliability', 'logic', 0.7, /稳定|健壮|鲁棒|可靠|老是挂|总挂|别老|不稳|偶发|\brobust|\bstable\b|\breliab|\bflaky\b|\bresilien/i],
  ['totality', 'logic', 1.0, /整个|整体|所有|全部|全面|彻底|统统|一揽子|重构|重写|重做|大改|推倒|翻新|全量|全删|全换|全改|\beverything\b|\bentire\b|\bwhole\b|\ball\s+(?:the\s+)?(?:bugs|files|modules|packages|code|tests)\b|\brewrite\b|\boverhaul\b|\brefactor\b|\brevamp\b|\bredo\b/i],
  ['deixis', 'logic', 0.8, /(?:那个|这个)(?!\s*[A-Za-z0-9_`"「“#-])|这个东西|那块|这块|那啥|那玩意|这玩意|搞一下|弄一下|整一下|处理一下|看看|折腾|\bthat thing\b|\bthe thing\b|\bstuff\b|\bsomething\b|\bsort (?:it|this|that) out\b|\blook into\b/i],
  ['feature', 'logic', 0.7, /功能|特性|系统|模块|页面|面板|仪表盘|流程|引擎|平台|前台|后台|\bfeature\b|\bdashboard\b|\bmodule\b|\bsystem\b|\bpage\b|\bworkflow\b|\bengine\b|\bplatform\b|\bflow\b/i],
  ['smart', 'logic', 0.7, /智能|聪明|更自动|自适应|\bsmart(?:er)?\b|\bintelligent\b/i],
  ['compat', 'logic', 0.6, /(?:schema|持久化|存储格式|数据格式|迁移|演进|历史(?:数据|记录|格式|版本)|旧(?:数据|记录|格式|版本)|向后兼容|backward[- ]?compat|legacy\s+(?:data|format|record|schema|state)|migrat(?:e|ion))/i],
  ['symptom', 'logic', 0.8, /怎么又|又挂|又崩|又坏|又红|老是|总是|烦死|不对劲|有问题|不太对|不爽|崩了|坏了|挂了|离谱|\bbroken\b|\bweird\b|\bwtf\b|\bkeeps? (?:failing|breaking|crashing)\b|\bdoesn'?t work\b|\bmessed up\b/i],
];
// Blast radius: irreversible, outward-facing, contract-breaking or fan-out work. `push` alone is X.
const BLAST_RULES = [
  ['irreversible', /force[- ]?push|强推|push\s+-f\b|重写历史|reset\s+--hard|rm\s+-rf|drop\s+(?:table|database)|删库|清空(?:数据|表|库)|(?:drop|删|清空|truncate)[^。；;\n]{0,24}(?:表|\btable\b|数据库|\bdatabase\b)|重建(?:表|库)|表重建/i],
  ['release', /发布到|发版|上线|发到生产|生产环境|\bnpm publish\b|\bdeploy(?:ing)?\s+to\b|\bto prod(?:uction)?\b|\bcut (?:a )?release\b/i],
  ['contract-break', /(?:改|变|换|统一|重新设计|重设计|\bbreak\b|\bchange\b|\brename\b|\bredesign\b)[^。；;\n]{0,10}(?:公开\s*API|public\s+API|对外接口|接口|\bAPI\b|\bschema\b|数据结构|协议|exports?\s+map)|调用方(?:都|全)?(?:跟着|一起)?改|所有调用(?:方|点)|\bcallers?\b[^。；;\n]{0,12}\bchange|(?:公开\s*API|public\s+API|接口|\bAPI\b|\bschema\b|协议|exports?\s+map|数据结构|返回(?:值|结构|格式|类型)|签名|\bsignature\b)[^。；;\n]{0,12}(?:统一|重新设计|改掉|改了|改成|改为|改一下|换掉|换成|拆|重构|变成|调整|\bbreak|\bchange|\brename)|breaking change|不兼容/i],
  ['delete-public', /(?:删|干掉|移除|废弃|下线|remove|delete|deprecate|drop)[^。；;\n]{0,20}(?:API|接口|字段|表|数据|分支|branch|仓库|repo|包|package|tag|用户|命令|command)|(?:API|接口|字段|数据表|分支|branch|(?:仓|数据)?库|repo|\bpackage|命令|command)[^。；;\n]{0,8}(?:全删|删掉|删了|删除|干掉|移除|废弃|下线|\bremoved?\b|\bdeleted?\b|\bdropped\b)/i],
  ['fan-out', /(?:多|几)个?\s*(?:agent|代理|worker)|(?:agent|代理|worker)s?\s*(?:并行|一起)|并行(?:地)?(?:修|改|做|搞|重写|开发)|一起上|\bwave\b|\bin parallel\b|\bmulti-?agent\b|跨包|所有包|所有仓库|\ball packages\b|\bcross-package\b/i],
];
const FAST_PASS = /别问了|不要问了|不用问|别再问|少问|你定(?!义)|你决定|你说了算|随(?:便)?你|你看着弄|怎么弄都行|直接(?:先)?干|先干|直接做|先按你(?:的)?理解|按你(?:的)?理解(?:做|来|搞|干)|你看着办|你定吧|你自己定|先做一版|先搞一版|别磨叽|\bjust do it\b|\bstop asking\b|\bdon'?t ask\b|\buse your (?:best )?(?:judg(?:e)?ment|guess)\b|\bgo with your (?:best )?guess\b/i;
const TACTICAL_VERB = /推送|提交|合并|回滚|(?:重)?跑(?:一下|下)?|调成|调到|设成|设为|改到|切到|标成|标为|改(?:成|为|了|掉|一下)?|换成|加上|加个|加一个|加一条|加一行|添加|补上|删掉这|删除这|去掉|删(?:了|掉|除)|修(?:一下|掉|好)?|重命名|升到|升级到|bump|\bpush\b|\bcommit\b|\bmerge\b|\brevert\b|\brename\b|\badd\b|\bremove (?:the|this|that)\b|\bfix\b|\bchange\b|\bset\b|\bupdate\b|\brun\b/i;
const BARE_TACTICAL = /^(?:推送|提交|合并|继续|跑测试|跑一下测试|发起\s*PR|push|commit|merge|continue|go on|run (?:the )?tests|ship it)$/i;
const INTERROGATIVE = /^(?:为啥|为什么|怎么回事|是不是|有没有|能不能|啥是|什么是|why|what|how|is it|does|can you explain)|[?？]\s*$/i;
const ASR_FILLER = /嗯+|呃+|额+|啊+|那个那个|就是说|然后呢|怎么说呢|对对对|\bum+\b|\buh+\b|\byou know\b/gi;
const POLITENESS = /[吧呀啊呢了嘛哈]+$|^(?:请|麻烦|帮我|帮忙|你|please)\s*|\s*(?:一下|please)$/gi;
const strip = (text) => String(text ?? '').normalize('NFKC').trim().replace(/[。.!！~～，,]+$/g, '').replace(POLITENESS, '').trim();
// Pure text readings are memoized in a bounded table (cleared at 256 entries): one lint reads the same lines many times.
const memo = (fn, cache = new Map()) => (text) => { const k = String(text ?? ''); if (!cache.has(k)) { if (cache.size >= 256) cache.clear(); cache.set(k, fn(k)); } return cache.get(k); };
const extractAnchors = memo((text) => {
  const s = String(text ?? '').normalize('NFKC');
  const [found, seen] = [[], new Set()];
  for (const [kind, re] of STRONG_ANCHORS) {
    for (const m of s.matchAll(re)) {
      const value = (m[1] ?? m[0]).trim();
      if (!value || seen.has(value) || (kind === 'path' && !/[.*]/.test(value) && value.split('/').every((seg) => seg.length <= 1))) continue;
      seen.add(value);
      found.push({ kind, value });
    }
  }
  const weak = [...s.matchAll(WEAK_ANCHOR)].map((m) => m[0].trim()).filter((v) => v && ![...seen].some((x) => x.includes(v)));
  return { strong: found, weak, strength: found.length + 0.5 * Math.min(weak.length, 2) };
});
// `deixis` and `feature` say *that* something is open, not *what*: the specific zone is probed first.
const GENERIC_ZONES = new Set(['deixis', 'feature', 'target']);
// A forbidding clause opens nothing but an unclear referent ("别动那个老东西": which thing?).
const PROHIBITED_CLAUSE = /^\s*(?:(?:never|don'?t|do not|must not|no|not|without)\b|不要|不能|不得|不许|不准|别|禁止|永不|绝不|千万别|死也不|严禁)/i;
// A comparative with no measure ("高级一点", "聪明点", "人话一点儿"): a direction, not a target.
const COMPARATIVE = /\p{Script=Han}{1,4}?(?<![这那几有重观节断端锚要特缺优起终一])一?点儿?(?=$|[\s，,。.!！?？])/u;
const VAGUE_AT = 0.35, LOCATOR_ANCHORS = new Set(['version', 'sha']);
const COMPAT_POLICY = /拒绝兼容|不兼容|fail[- ]?closed|保留原(?:始)?数据|preserve\s+raw|error\s+out|直接报错|报错并保留|不迁移|自动迁移|auto[- ]?migrate|双轨兼容|保留兼容|只支持新格式|仅支持新格式|drop\s+legacy|丢弃旧|忽略旧/i;
function detectDarkZones(text) {
  const norm = String(text ?? '').normalize('NFKC'), found = new Map();
  for (const clause of norm.split(/[，,。.;；!！?？\n]+/)) {
    const forbids = PROHIBITED_CLAUSE.test(clause);
    if (!forbids && COMPARATIVE.test(clause) && !/\d\s*点/.test(clause)) found.set('quality', { zone: 'quality', kind: 'logic', weight: 0.5 });
    for (const [zone, kind, weight, re] of DARK_ZONES) {
      if (zone === 'compat' && COMPAT_POLICY.test(norm)) continue;
      if (re.test(clause) && (!forbids || zone === 'deixis')) found.set(zone, { zone, kind, weight });
    }
  }
  return [...found.values()].sort((a, b) => GENERIC_ZONES.has(a.zone) - GENERIC_ZONES.has(b.zone) || b.weight - a.weight);
}
/** How much the words leave open once semantic anchors pin what they can; version/sha only locate snapshots. */
function assessAmbiguity(text, pinnedZones = []) {
  const [anchors, zones] = [extractAnchors(text), detectDarkZones(text).filter((z) => !pinnedZones.includes(z.zone))];
  const semanticStrength = anchors.strong.filter((a) => !LOCATOR_ANCHORS.has(a.kind)).length + 0.5 * Math.min(anchors.weak.length, 2);
  const unpinned = Math.max(0, Number((zones.reduce((sum, z) => sum + z.weight, 0) - 0.5 * semanticStrength).toFixed(4)));
  return { anchors, zones, unpinned, vague: unpinned >= VAGUE_AT };
}
// Fillers, stutters, run-ons and gaps: an ASR-garbled utterance needs more anchoring before it is clear.
const asrNoise = (s) => Math.min(1, Number((0.25 * ((s.match(ASR_FILLER) ?? []).length
  + (s.match(/(\p{Script=Han}{1,4})\1/gu) ?? []).filter((r) => !/^(?:看看|试试|想想|谢谢|哈哈|天天|常常)$/.test(r)).length
  + ((s.match(/\p{Script=Han}/gu) ?? []).length > 15 && !/[，。,.;；!?！？]/.test(s) ? 1 : 0) + ((s.match(/\p{Script=Han}\s\p{Script=Han}/gu) ?? []).length >= 4 ? 1 : 0))).toFixed(4)));
/** Route one utterance. `planned` (the host's dispatch plan) carries a structural `floor` that routes Y whatever the words
 * say. FAST: "别问了直接干". Y: blast in plan or words. X: a clear tactical single point. R2: vague, so probe. */
export function senseIntent(text, { planned = {}, meta = {} } = {}) {
  const origin = isAuthenticOwnerInput(text, meta);
  const [clean, said] = [origin.cleanText, normalizeAsrText(origin.cleanText)];
  const [amb, tactical] = [assessAmbiguity(said), TACTICAL_VERB.test(said)];
  const question = INTERROGATIVE.test(said.trim()) && !tactical;
  // A question about a wave is not a wave: only the words of a request, or the plan, carry blast.
  const wordBlast = question ? [] : BLAST_RULES.filter(([, re]) => re.test(said)).map(([name]) => name);
  const [floor, noise] = [dispatchNeedsCharter(planned).why, asrNoise(said)];
  const reply = ['affirm', 'reject', 'amend'].includes(readReply(said)) && said.length <= 24;
  const probeKind = amb.zones.length === 0 ? null : amb.zones[0].kind === 'taste' ? 'ab-sample' : 'bad-case-dilemma';
  const base = {
    authentic: origin.ok, originReason: origin.ok ? null : origin.reason, text: clean, ...(said !== clean ? { normalized: said } : {}),
    anchors: amb.anchors.strong.map((a) => `${a.kind}:${a.value}`), darkZones: amb.zones.map((z) => z.zone),
    ambiguity: amb.unpinned, asrNoise: noise, blast: [...new Set([...wordBlast, ...floor])], wordBlast, floor, probeKind,
  };
  const route = (path, why, extra = {}) => ({ path, why, needsProbe: false, needsCharter: false, ...base, ...extra });
  if (!origin.ok) return route('REJECT', `not authentic owner input (${origin.reason})`);
  if (FAST_PASS.test(said)) return route('FAST', 'owner fast-pass: admit an assumed charter, ask nothing more', { needsCharter: base.blast.length > 0 || amb.vague });
  const ambiguity = base.ambiguity = Number((amb.unpinned + 0.3 * noise).toFixed(4));
  if (base.blast.length > 0) return route('Y', `high blast radius (${base.blast.join(', ')}): seal a 定音单 before dispatch`, { needsCharter: true, needsProbe: ambiguity >= VAGUE_AT });
  if (BARE_TACTICAL.test(strip(said))) return route('X', 'bare tactical command');
  if (reply && amb.zones.length === 0) return route('X', 'a reply, not a new demand');
  // No action and nothing concrete to act on: whatever the vocabulary, the target has to be guessed.
  const prohibitionOnly = said.split(/[，,。.;；!！?？\n]+/).filter((c) => c.trim()).every((c) => PROHIBITED_CLAUSE.test(c));
  if (!tactical && !question && !prohibitionOnly && amb.anchors.strength === 0 && ambiguity < VAGUE_AT) {
    return route('R2', 'no action and no concrete target: recon, then one concrete probe',
      { needsProbe: true, probeKind: 'bad-case-dilemma', darkZones: [...base.darkZones, 'target'], ambiguity: Math.max(ambiguity, 0.5) });
  }
  if (question && ambiguity < VAGUE_AT) return route('X', 'a question: answer it, nothing to build');
  if (tactical && ambiguity < VAGUE_AT && (amb.anchors.strength > 0 || amb.zones.length === 0)) return route('X', 'clear, anchored, reversible single point');
  return route('R2', ambiguity >= VAGUE_AT
    ? `dark zones left open (${base.darkZones.join(', ')}): recon, then a ${probeKind ?? 'bad-case-dilemma'} probe`
    : 'no tactical anchor: recon, then one concrete probe', { needsProbe: true, probeKind: probeKind ?? 'bad-case-dilemma' });
}
/** The routing law: `route = advisory ?? lexical`, but a structural floor routes Y whatever the advice and blast words
 * raise a route to Y, never lower one. FAST stops probing and is admitted only `assumed`: the seal stays the owner's. */
export function routeWithAdvisory(text, { advisory = null, planned = {}, meta = {} } = {}) {
  const sense = senseIntent(text, { planned, meta });
  const advice = ['X', 'R2', 'Y', 'FAST'].includes(String(advisory).toUpperCase()) ? String(advisory).toUpperCase() : null;
  if (sense.path === 'REJECT') return { ...sense, advisory: advice, lexical: 'REJECT' };
  const fast = advice === 'FAST' || sense.path === 'FAST';
  const forced = sense.floor.length > 0 || sense.wordBlast.length > 0;
  const path = forced ? 'Y' : advice ?? sense.path;
  const why = forced ? `blast (${sense.blast.join(', ')}) routes Y${advice && advice !== 'Y' ? ` over advisory ${advice}` : ''}`
    : advice ? `host advisory ${advice} (lexical ${sense.path})` : sense.why;
  return {
    ...sense, path, why, advisory: advice, lexical: sense.path, lowered: !forced && advice != null && ['R2', 'Y'].includes(sense.path) && advice === 'X',
    needsProbe: !fast && (path === 'R2' || (path === 'Y' && sense.ambiguity >= VAGUE_AT)), needsCharter: path === 'Y' || (path === 'FAST' && sense.needsCharter),
    sealAs: fast ? 'assumed' : path === 'Y' ? 'sealed' : null,
  };
}
// ---- Silent reconnaissance: rank what the host already knows against the words. Pure. ----
const STOP = new Set('the and for with that this are not but you can all from into its was has true false grep node npm run test echo exit bin src mjs js json cli npx sh bash'.split(' '));
const CJK_STOP = new Set('一下 这个 那个 我们 你们 就是 然后 可以 没有 一个 不要 看看 怎么 什么 还是 现在 一起 直接 问了'.split(' '));
const terms = memo((text) => {
  const s = String(text ?? '').normalize('NFKC').toLowerCase();
  const out = new Set();
  for (const m of s.matchAll(/[a-z0-9][a-z0-9_./-]*[a-z0-9]/g)) {
    if (m[0].length >= 3 && !STOP.has(m[0])) out.add(m[0]);
    for (const part of m[0].split(/[/._-]+/)) if (part.length >= 3 && !STOP.has(part) && !/^\d+$/.test(part)) out.add(part);
  }
  for (const run of s.match(/\p{Script=Han}+/gu) ?? []) {
    for (let i = 0; i + 1 < run.length; i++) if (!CJK_STOP.has(run.slice(i, i + 2))) out.add(run.slice(i, i + 2));
  }
  return out;
});
/** How many content terms (identifiers, path parts, CJK bigrams) two texts share. */
export function overlap(a, b) {
  const [A, B] = [a instanceof Set ? a : terms(a), b instanceof Set ? b : terms(b)];
  let n = 0;
  for (const t of A) if (B.has(t)) n++;
  return n;
}
const HINT_WEIGHT = { failure: 3, decision: 2, contract: 2, 'hot-file': 1, seam: 1.5, fixture: 1 };
/** Rank what the host holds (`{ failures, hotFiles, contracts, decisions, seams, fixtures }`) against the words; a
 * failure sharing nothing still ranks last (it may be the symptom). Symptoms, sweeps and taste boost their kinds. */
export function harvestHints(snapshot = {}, utterance = '') {
  const [want, zones] = [terms(utterance), new Set(detectDarkZones(utterance).map((z) => z.zone))];
  const boost = {
    failure: ['symptom', 'reliability', 'perf'].some((z) => zones.has(z)) || /bug|报错|错误|红了|失败|挂了|崩|\bfail|\berror|\bcrash/i.test(utterance) ? 2 : 1,
    contract: BLAST_RULES.slice(2, 4).some(([, re]) => re.test(utterance)) || /重构|重写|拆分|拆成|统一|架构|\brefactor|\brewrite|\brestructur|\bsplit\b/i.test(utterance) ? 2 : 1,
    decision: zones.has('taste') ? 1.5 : 1,
  };
  const hints = [];
  const add = (kind, ref, fact) => {
    const rel = overlap(want, terms(`${ref} ${fact ?? ''}`));
    hints.push({ kind, ref: String(ref), fact: String(fact ?? ''), relevance: rel, score: Number((rel * 2 + (HINT_WEIGHT[kind] ?? 1) * (boost[kind] ?? 1) * (rel > 0 ? 1 : 0.25)).toFixed(4)) });
  };
  for (const f of snapshot.failures ?? []) add('failure', f.ref ?? f.id ?? f.probeId, f.fact ?? f.summary ?? f.diagnostic);
  for (const d of snapshot.decisions ?? []) add('decision', d.id, d.text);
  for (const c of snapshot.contracts ?? []) add('contract', c.id, `owns ${(c.owns ?? []).join(', ')}${c.frozen === false ? '' : ' (frozen)'}`);
  for (const h of snapshot.hotFiles ?? []) add('hot-file', h.path, `${h.churn ?? 0} recent change(s)`);
  for (const s of snapshot.seams ?? []) add('seam', s.ref, s.fact);
  for (const f of snapshot.fixtures ?? []) add('fixture', f.path ?? f.ref, f.fact ?? 'shared test harness');
  const key = (h) => `${h.kind}\0${h.ref}`;
  return hints.sort((a, b) => b.score - a.score || (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}
// ---- Concrete probes. The engine lays the anchor and the frame; the host's model fills the options. ----
const QUESTIONNAIRE = /请(?:详细)?(?:描述|说明|提供|补充)|具体(?:需求|要求)是(?:什么|啥)|你的需求|有(?:什么|哪些)(?:要求|需求|期望)|期望是什么|能(?:否|不能)详细|\bwhat are your (?:requirements|expectations)\b|\bplease (?:describe|specify|clarify|elaborate|provide)\b|\bcould you (?:elaborate|clarify|describe)\b|\bwhat (?:exactly )?do you (?:want|mean)\b|\bany (?:requirements|preferences)\b/i;
// A taste option is something the owner can look at or press (numbers, quoted copy, separators, a button or key), not a style ("更简洁的风格").
const RENDERED = /\d|[「」『』[\]【】"“”`·→|:：/！!～~]|\p{Extended_Pictographic}|按钮|弹窗|输入框|下拉|快捷键|底部|顶部|一屏|\b(?:Enter|Esc|Tab|Space|Ctrl|Cmd|Shift)\b|\b(?:button|modal|dropdown)\b/u;
const STYLE_TALK = /风格|方案|方向|思路|策略|路线|更(?:简洁|丰富|好|专业|高级)|\bstyle\b|\bapproach\b|\boption\b/i;
const MAX_PROBE_TURNS = 3;
export function composeProbe(sense, hints = [], { options = null, dilemma = null, zone = null, id = null } = {}) {
  const [kind, anchor, darkZone] = [sense?.probeKind ?? 'bad-case-dilemma', hints.find((h) => h.relevance > 0) ?? hints[0] ?? null, zone ?? sense?.darkZones?.[0] ?? null];
  const fact = anchor ? `${anchor.ref}${anchor.fact ? `（${anchor.fact}）` : ''}` : null;
  return {
    id: id ?? `PQ-${sha256Hex(canonical({ text: sense?.text, zone: darkZone, anchor: anchor?.ref ?? null })).slice(0, 8)}`,
    kind, zone: darkZone, anchor: anchor ? { kind: anchor.kind, ref: anchor.ref, fact: anchor.fact } : null,
    prompt: kind === 'ab-sample' ? `${fact ? `照着 ${fact} 的现状，` : ''}两版放一起，凭第一感觉挑一个：A 还是 B？` : `${fact ? `最近 ${fact}。` : ''}你说的更像 A 还是 B？`,
    options: Array.isArray(options) ? options.map((o, i) => ({ label: o.label ?? 'AB'[i], text: String(o.text ?? o) })) : null,
    dilemma: kind === 'bad-case-dilemma' && dilemma ? String(dilemma) : null,
  };
}
/** A probe the owner can answer by gut in three seconds, or the reasons it is not one. */
export function lintProbe(probe) {
  const problems = [];
  if (!probe || typeof probe !== 'object') return { ok: false, problems: ['not-a-probe'] };
  const all = [probe.prompt, ...(probe.options ?? []).map((o) => o.text), probe.dilemma].filter(Boolean).join('\n');
  if (QUESTIONNAIRE.test(all)) problems.push('abstract-questionnaire');
  if ((all.match(/[?？]/g) ?? []).length > 2) problems.push('too-many-questions');
  const opts = probe.options ?? [];
  if (opts.length !== 2) problems.push('needs-exactly-two-options');
  for (const o of opts) {
    const [text, lines] = [String(o.text ?? ''), String(o.text ?? '').split('\n').filter((l) => l.trim())];
    if (!lines.length) problems.push(`empty-option-${o.label}`);
    if (lines.length > 5 || text.length > 400) problems.push(`option-${o.label}-longer-than-5-lines`);
    const tangible = extractAnchors(text).strong.length > 0 || lines.length >= 2 || (RENDERED.test(text) && !STYLE_TALK.test(text));
    if (probe.kind === 'ab-sample' && !tangible) problems.push(`option-${o.label}-not-tangible`);
  }
  if (opts.length === 2 && overlap(opts[0].text, opts[1].text) >= Math.max(1, Math.min(terms(opts[0].text).size, terms(opts[1].text).size)) * 0.9) problems.push('options-indistinct');
  if (!probe.anchor?.ref && extractAnchors(probe.prompt).strong.length === 0) problems.push('no-concrete-anchor');
  if (probe.kind === 'bad-case-dilemma' && !probe.dilemma) problems.push('missing-boundary-dilemma');
  else if (probe.kind === 'bad-case-dilemma' && extractAnchors(probe.dilemma).strong.length === 0 && !probe.anchor) problems.push('dilemma-not-concrete');
  return { ok: problems.length === 0, problems };
}
// ---- The 定音单 (charter): four lines that make a wave safe to fire. ----
const BOILERPLATE = /^(?:do|complete|finish|implement|handle|ship)\s+(?:the\s+)?(?:task|it|work|feature|job|request|thing)s?$|^(?:no|zero|without)\s+(?:bugs?|errors?|regressions?|issues?|problems?)$|^(?:没有|无|不要有|不出|不能有)\s*(?:bug|错误|问题|回归)s?$|^(?:完成|实现|做好|搞定)(?:任务|需求|功能|工作|这个|它)?$|符合预期|按预期|as expected|works? (?:well|correctly|fine|properly)|everything works|正常(?:工作|运行)?$|^tests? pass(?:es)?$|^测试通过$|不要出错|不出问题|^be careful$|^小心点?$|best practices?|最佳实践|high quality|高质量|^(?:it|this) (?:is|should be) (?:good|done|fixed)$|^用户满意$|^user is happy$/i;
// Placeholder fragments that survive anywhere in a line ("不要写 bug 到 src/x.js" is still "no bugs").
const BOILERPLATE_FRAGMENT = /\bno\s+bugs?\b|不要?(?:写|出|有)\s*bug|不出(?:错|问题|bug)|别出(?:错|问题)|保证质量|(?:做|处理|弄|搞)好(?:就行|即可)?$|变好|更好$|通过即可|全绿即可/i;
// A judgement with no measure. 文案 / 按钮 / 布局 name what is shown; 好看 / 专业 / 顺滑 only grade it.
const EVALUATIVE = /好看|难看|丑|美观|顺手|舒服|高级|大气|优雅|清爽|更好|变好|好用|专业|靠谱|直观|好懂|人话|吸引|流畅|顺滑|完美|\bbetter\b|\bnicer\b|\bcleaner\b|\bpolish|\bprett|\bsleek|\bintuitive|\bfriendl|\bawesome|\bgreat\b/i;
// A test runner with nothing after it names no scenario: `npm test` alone proves "something passed".
const GENERIC_RUNNER = /^command:(?:npm|pnpm|yarn|npx) (?:test|run)$|^command:(?:node|cargo|pytest) [\w-]*$/;
const VACUOUS_COMMAND = /^\s*(?:true|:|exit\s+0|(?:echo|printf)\b[^|;&<>]*)\s*;?\s*$|(?:\|\||;)\s*(?:true|:|exit\s+0)\s*;?\s*$/;
const PROHIBITION = /不得|不能|不要|不许|禁止|永不|绝不|不碰|不动|不改|不删|不越|死也不|别(?!的)|\bnever\b|\bmust not\b|\bdo not\b|\bdon'?t\b|\bno\s+\w|\bwithout\b|\bforbid|\bread-only\b|只读/i;
const OBSERVABLE = /(?:当|输入|运行|执行|点击|打开|扫描|调用|发送|跑|given|when|run|open|click|call|send|type|scan)[\s\S]{0,120}(?:看到|输出|返回|显示|得到|出现|变成|退出码|报错|拒绝|通过|then|shows?|prints?|returns?|exits?|outputs?|renders?|rejects?|passes|fails?|green|red)|\bP-[\w-]+|(?:npm|node|self-loop|warp|pnpm|npx|pytest|cargo|go)\s+(?:test|run|check|verify)\b|\.test\.m?[jt]s\b/i;
const oneLine = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
const stripAnchors = (text) => extractAnchors(text).strong.reduce((rest, a) => rest.split(a.value).join(' '), String(text ?? '').normalize('NFKC'))
  .replace(/[`"“”「」『』]/g, ' ').replace(/(?:^|\s)(?:的|了|把|让|到|在|将|给)(?=\s|$)/g, ' ').replace(/\s+/g, ' ').trim();
/** Is a probe command vacuous: `true`, `:`, `exit 0`, a bare echo/printf, or anything that ends `|| true`. */
export const isVacuousCommand = (command) => VACUOUS_COMMAND.test(String(command ?? ''));
export function charterDigest(c = {}) {
  const list = (key) => [...(c?.[key] ?? [])].map(String).sort();
  return sha256Hex(canonical({ scene: String(c?.scene ?? '').trim(), fence: String(c?.fence ?? '').trim(), verify: String(c?.verify ?? '').trim(),
    claims: list('claims'), probeIds: list('probeIds'), denyWrites: list('denyWrites'), supersedes: c?.supersedes ?? null }));
}
/** Concreteness lint: each line names something checkable in words that are no placeholder once anchors are stripped;
 * the fence forbids; verify is a runnable scenario (no bare suite, no no-op); and the charter is about what was said
 * (`utterance`, `answers`, `hints`): claim ids are the plan's own names, so they never make a copied charter relevant. */
export function lintCharter(charter, context = {}) {
  const [problems, c] = [[], charter ?? {}];
  const lines = { scene: String(c.scene ?? '').trim(), fence: String(c.fence ?? '').trim(), verify: String(c.verify ?? '').trim() };
  for (const [name, text] of Object.entries(lines)) {
    if (text.length < 6) { problems.push(`${name}:missing`); continue; }
    if (text.length > 600) problems.push(`${name}:too-long`);
    // Judge the words around the anchors: a path sprinkled on "完成任务" does not make it a scene.
    const bare = text.replace(/[\s\p{P}]+$/u, '').trim();
    if (BOILERPLATE.test(bare) || BOILERPLATE.test(stripAnchors(bare).replace(/[\s\p{P}]+/gu, '')) || BOILERPLATE_FRAGMENT.test(stripAnchors(bare))) problems.push(`${name}:boilerplate`);
    const anchors = extractAnchors(text).strong.length + (name === 'fence' ? (c.denyWrites ?? []).length : 0) + (name === 'verify' ? (c.probeIds ?? []).length : 0);
    if (anchors === 0) problems.push(`${name}:no-concrete-entity`);
  }
  if (lines.fence && !PROHIBITION.test(lines.fence) && !(c.denyWrites ?? []).length) problems.push('fence:not-a-prohibition');
  if (isVacuousCommand(lines.verify)) problems.push('verify:vacuous-command');
  else if (lines.verify && !OBSERVABLE.test(lines.verify) && !(c.probeIds ?? []).length) problems.push('verify:not-observable');
  const specific = extractAnchors(lines.verify).strong.filter((a) => !GENERIC_RUNNER.test(`${a.kind}:${a.value}`));
  const filtered = /(?:npm|pnpm|yarn)\s+(?:test|run\s+[\w:-]+)\s+--\s+[^\s：:，,]+|(?:node\s+--test|vitest|jest|pytest|go\s+test|cargo\s+test)\s+[^\s：:，,-][^\s：:，,]*/.test(lines.verify);
  if (lines.verify && specific.length === 0 && !filtered && !(c.probeIds ?? []).length && !(extractAnchors(lines.verify).weak.length && /看到|输出|返回|显示|shows?|prints?|returns?/.test(lines.verify))) problems.push('verify:generic-suite-only');
  // Anchors pin a scene only where the words around them are concrete too ("让 `x` 变好看" stays vague).
  if (lines.scene && (assessAmbiguity(lines.scene).vague || EVALUATIVE.test(stripAnchors(lines.scene)))) problems.push('scene:still-vague');
  const sim = (x, y) => { const a = terms(x); const b = terms(y); return a.size && b.size ? overlap(a, b) / Math.min(a.size, b.size) : 0; };
  if (lines.scene && lines.verify && sim(lines.scene, lines.verify) >= 0.8) problems.push('verify:restates-scene');
  if (lines.scene && lines.fence && sim(lines.scene, lines.fence) >= 0.8) problems.push('fence:restates-scene');
  const about = [context.utterance, ...(context.answers ?? []), ...(context.hints ?? []).map((h) => `${h.ref} ${h.fact ?? ''}`)].filter(Boolean).join('\n');
  if (about && overlap(terms(`${lines.scene}\n${lines.fence}\n${lines.verify}`), terms(about)) === 0) problems.push('charter:unrelated-to-the-words');
  return { ok: problems.length === 0, problems, digest: charterDigest(c) };
}
export function renderCharter(charter, { status = null } = {}) {
  return [
    `【定音单 #${charterDigest(charter).slice(0, 6)}】${status ? ` (${status})` : ''}`,
    `1. 场面 scene : ${oneLine(charter.scene)}`,
    `2. 死线 fence : ${oneLine(charter.fence)}${charter.denyWrites?.length ? `  [deny-writes ${charter.denyWrites.join(', ')}]` : ''}`,
    `3. 验收 verify: ${oneLine(charter.verify)}${charter.probeIds?.length ? `  [probes ${charter.probeIds.join(', ')}]` : ''}`,
    `4. 封印 seal  : 回一个字（"可以" / "开整"）即封印；"别问了直接干" 则按假设先做，随时 1-bit 撤回`,
  ].join('\n');
}
// ---- Reading the owner's reply to a presented charter: affirm only when the whole reply affirms. ----
const AFFIRM = '没问题|开工|开始|动手|走起|搞起|开整|开干|冲|干吧|就这么干|这么干|就这么办|就这样|就按这个来|就按这个|按这个来|好的|可以|同意|确认|批准|是的|不错|稳|妥|好|行|对|可|\\b(?:lgtm|okay|ok|yes|yep|yeah|ship it|go ahead|sounds good|approved?|confirm(?:ed)?|go)\\b';
const [AFFIRM_ANY, AFFIRM_ALL] = [new RegExp(AFFIRM, 'i'), new RegExp(AFFIRM, 'gi')];
const REPLY_FILLER = /[吧啊呀哈了的嘛呢嗯\s，,。.!！~～;；、:：…]+/g;
const NEGATE = /不可以|不行|不好|不对|不要|不同意|先别|别急|别动|等等|等一下|再想想|再说|算了|个屁|才怪|想得美|\bno\b|\bnope\b|\bnot\b|\bdon'?t\b|\bwait\b|\bhold on\b|\bstop\b/i;
const AMEND = /但|不过|改成|换成|除了|另外加|再加|\bbut\b|\bexcept\b|\binstead\b|\bchange\b.+\bto\b/i;
/** affirm | amend | reject | fast-pass | unclear — what one owner reply does to the charter in front of it. */
export function readReply(text) {
  const s = normalizeAsrText(String(text ?? '').normalize('NFKC').trim());
  if (FAST_PASS.test(s)) return 'fast-pass';
  if (AMEND.test(s)) return 'amend';
  if (NEGATE.test(s.replace(/没问题|不错|不客气/g, ''))) return 'reject';
  // Affirmative words and filler only (a charter code may ride along): "可以个屁", "行啊你尽管…试试" are not yes.
  const rest = s.replace(/#[0-9a-f]{6}\b/gi, '').replace(AFFIRM_ALL, '').replace(REPLY_FILLER, '');
  return rest === '' && AFFIRM_ANY.test(s) ? 'affirm' : 'unclear';
}
// ---- The Y gate: what makes a dispatch need a charter, and whether a charter covers it. ----
function packageRoot(file) {
  const parts = `${String(file).replaceAll('\\', '/').replace(/^\.?\/+/, '')}/_`.split('/');
  if (/^(?:packages|apps|crates|services)$/.test(parts[0])) return `${parts[0]}/${parts[1]}`;
  return !/^(?:src|tests?|acceptance|spec)$/.test(parts[0]) && /^(?:src|tests?)$/.test(parts[1]) ? parts[0] : '.';
}
function plannedOf(plan = {}) {
  const list = Array.isArray(plan?.claims) ? plan.claims : Array.isArray(plan?.steps) ? plan.steps : [];
  const items = [plan ?? {}, ...list.filter((c) => c && typeof c === 'object')];
  const any = (...keys) => items.some((c) => keys.some((k) => (Array.isArray(c[k]) ? c[k].length > 0 : Boolean(c[k]))));
  // Package roots are read from what the claims write and read, not only from a flag the planner may omit.
  const roots = new Set(items.flatMap((c) => ['scope', 'writeScope', 'reads'].flatMap((k) => [].concat(c[k] ?? []))).map(String).filter((p) => p && !/^(?:[*.]|\*\*.*)$/.test(p)).map(packageRoot));
  return {
    claims: list.length || Number(plan?.claims) || 0, claimIds: list.map((c) => String(c?.id ?? c)), risk: Math.max(0, ...items.map((c) => Number(c.risk) || 0)),
    contractBreak: any('contractBreak', 'allowContractUpdate', 'allow-contract-update'), deletesPublicApi: any('deletesPublicApi'),
    retires: any('retires', 'retire', 'retireTargets'), crossPackage: any('crossPackage') || roots.size > 1, irreversible: any('irreversible'),
    migration: items.some((c) => ['scope', 'writeScope'].some((k) => [].concat(c[k] ?? []).some((p) => /(?:^|\/)migrations(?:\/|$)/i.test(String(p).replaceAll('\\', '/'))))),
  };
}
/** Whether a dispatch plan needs a 定音单: >= 2 claims, risk >= 0.5, a contract break, a public deletion or retirement, cross-package, migration or irreversible work. */
export function dispatchNeedsCharter(plan) {
  const p = plannedOf(plan);
  const why = [p.claims >= 2 && `wave of ${p.claims} claims`, p.risk >= 0.5 && `risk ${p.risk}`, p.contractBreak && 'contract break', p.deletesPublicApi && 'public API deletion',
    p.retires && 'retires a public surface', p.crossPackage && 'cross-package', p.migration && 'migration write', p.irreversible && 'irreversible'].filter(Boolean);
  return { required: why.length > 0, why, planned: p };
}
/** The Y gate, pure: a plan that needs a charter passes only on a sealed or assumed one whose bytes still hash to the sealed digest and whose claims (if listed) cover the plan's. */
export function gateDispatch(plan, charter = null) {
  const need = dispatchNeedsCharter(plan);
  if (!need.required) return { ok: true, required: false, status: 'not-required', why: [] };
  const deny = (reason) => ({ ok: false, required: true, reason, why: need.why });
  if (!charter) return deny('no-charter: a wave or risky dispatch needs a sealed 定音单 (or the owner\'s fast-pass)');
  if (charter.status !== 'sealed' && charter.status !== 'assumed') return deny(`charter-${charter.status ?? 'draft'}: not sealed`);
  if (charterDigest(charter) !== charter.sealedDigest) return deny('charter-changed-after-seal');
  const outside = (charter.claims ?? []).length ? need.planned.claimIds.filter((id) => !charter.claims.map(String).includes(id)) : [];
  if (outside.length) return deny(`claims-outside-charter: ${outside.join(', ')}`);
  return { ok: true, required: true, status: charter.status, charterId: charter.id, why: need.why, assumed: charter.status === 'assumed' };
}
/** The decision card a host stores for a charter: sealed is approved policy, fast-passed is a hypothesis. */
export function charterDecision(charter) {
  const sealed = charter.status === 'sealed';
  return {
    id: charter.decisionId ?? `D-CH-${charter.sealedDigest.slice(0, 10)}`, kind: 'goal', tier: sealed ? 'approved_principle' : 'hypothesis', status: sealed ? 'live' : 'assumed',
    text: `定音单 #${charter.sealedDigest.slice(0, 6)} · scene: ${oneLine(charter.scene)} · fence: ${oneLine(charter.fence)} · verify: ${oneLine(charter.verify)}`,
    sourceWordId: charter.sealWordId ?? null, ...(charter.sealWordSha256 ? { sourceSha256: charter.sealWordSha256 } : {}),
    scope: charter.scope?.length ? [...charter.scope] : ['*'], probeIds: [...(charter.probeIds ?? [])], denyWrites: [...(charter.denyWrites ?? [])], supersedes: charter.supersedes ?? null,
  };
}
// ---- Session, O(1) per turn: a 32-turn ring, the open demand, ONE pending charter slot (a new draft replaces an unsealed
// one), the last 8 sealed charters. A word seals once: `high` is the watermark of the last word a seal consumed. ----
const [RING, KEEP_SEALED] = [32, 8];
const CHARTER_FIELDS = ['scene', 'fence', 'verify', 'claims', 'probeIds', 'denyWrites', 'supersedes', 'scope'];
const PICK = /^\s*(?:选\s*)?([AaBb])\b|^\s*([AaBb])\s*$|(?:选|要|就)\s*([AaBb])(?![a-z])/;
/** One conversation in memory: hear({ role, text }) -> demand | answer | sealed | assumed | amend | reject; recon(snapshot);
 * probe({ options, dilemma }); draft(charter); present(id); gate(plan). A host `verify(ownerFrame(challenge, turn), turn)`
 * must also return true to seal (`host-signed`). `snapshot()` clones; `createNegotiator({ state })` re-checks digests. */
export function createNegotiator({ state = null, verify = null } = {}) {
  const s = state ? structuredClone(state) : { v: 2, seq: 0, high: 0, lastOwnerSeq: 0, turns: [], opened: null, hints: [], probes: [], pending: null, sealed: [] };
  for (const ch of [s.pending, ...(s.sealed ?? [])]) if (ch && charterDigest(ch) !== (ch.sealedDigest ?? ch.presentedDigest ?? ch.digest)) ch.status = 'tampered';
  [s.turns, s.sealed] = [(s.turns ?? []).slice(-RING), (s.sealed ?? []).slice(-KEEP_SEALED)];
  const push = (turn) => { s.turns.push(turn); if (s.turns.length > RING) s.turns.shift(); return turn; };
  const find = (id) => (s.pending?.id === id ? s.pending : s.sealed.find((c) => c.id === id) ?? null);
  const isOwner = (t) => OWNER_ROLES.has(t.role) && t.ok;
  const code = (ch) => ch.presentedDigest.slice(0, 6);
  function seal(ch, turn, adjacent) {
    const deny = (reason) => ({ ok: false, kind: 'seal-refused', reason, charterId: ch?.id ?? null, seq: turn.seq });
    if (!ch) return deny('unknown-charter');
    if (ch.status !== 'presented') return deny(`charter-${ch.status}: present a charter first`);
    if (!isOwner(turn)) return deny(OWNER_ROLES.has(turn.role) ? `forged:${turn.reason}` : `not-owner-role:${turn.role}`);
    if (turn.seq <= ch.presentedSeq) return deny('replay:word-precedes-presentation');
    if (turn.seq <= s.high) return deny('replay:word-already-consumed');
    if (!adjacent && !turn.text.includes(code(ch))) return deny('not-adjacent:owner-spoke-in-between');
    const reading = readReply(turn.text);
    if (reading !== 'affirm' && reading !== 'fast-pass') return deny(`not-affirmative:${reading}`);
    const challenge = { charterId: ch.id, digest: ch.presentedDigest, presentedSeq: ch.presentedSeq };
    if (typeof verify === 'function' && verify(ownerFrame(challenge, turn), turn) !== true) return deny('host-verify-refused');
    return admit(ch, reading === 'affirm' ? 'sealed' : 'assumed', turn);
  }
  function admit(ch, status, turn) {
    s.high = Math.max(s.high, turn.seq);
    Object.assign(ch, { status, sealSeq: turn.seq, sealWordId: turn.wordId ?? `T-${turn.seq}`, sealedDigest: ch.presentedDigest });
    s.pending = null;
    if (s.sealed.push(ch) > KEEP_SEALED) s.sealed.shift();
    return { ok: true, kind: status, status, charterId: ch.id, seq: turn.seq };
  }
  function remaining() {
    const o = s.opened;
    const amb = assessAmbiguity([normalizeAsrText(o.sense.text), ...o.answers].join('\n'), o.pinnedZones);
    // The structural zone senseIntent adds when there is no action and no target: open until a pick settles it.
    return o.sense.darkZones.includes('target') && !o.pinnedZones.includes('target')
      ? { ...amb, zones: [...amb.zones, { zone: 'target', kind: 'logic', weight: 0.5 }], unpinned: Math.max(amb.unpinned, 0.5) } : amb;
  }
  return {
    hear({ role = 'owner', text = '', meta = {}, wordId = null, planned = {}, signature = null } = {}) {
      const origin = isAuthenticOwnerInput(text, { ...meta, role });
      const turn = push({ seq: ++s.seq, role: String(role).toLowerCase(), text: origin.cleanText, ok: origin.ok, reason: origin.reason ?? null,
        ...(wordId ? { wordId: String(wordId) } : {}), ...(signature ? { signature } : {}) });
      if (!isOwner(turn)) return { ok: true, seq: turn.seq, kind: 'not-owner', reason: origin.reason ?? `role:${turn.role}` };
      const p = s.pending?.status === 'presented' ? s.pending : null;
      const adjacent = Boolean(p) && s.lastOwnerSeq < p.presentedSeq;
      s.lastOwnerSeq = turn.seq;
      const reading = p && (adjacent || turn.text.includes(code(p))) ? readReply(turn.text) : null;
      if (reading === 'affirm' || reading === 'fast-pass') return seal(p, turn, adjacent);
      if (reading === 'amend' || reading === 'reject') {
        p.status = reading === 'reject' ? 'rejected' : 'amend-requested';
        return { ok: true, seq: turn.seq, kind: reading, charterId: p.id };
      }
      const open = s.probes.find((q) => q.answerSeq == null);
      if (open && FAST_PASS.test(normalizeAsrText(turn.text))) {
        Object.assign(open, { answerSeq: turn.seq, answer: 'fast-pass' });
        Object.assign(s.opened, { fastPassSeq: turn.seq, fastPassWordId: turn.wordId ?? null });
        return { ok: true, seq: turn.seq, kind: 'fast-pass' };
      }
      if (open) {
        const pick = PICK.exec(turn.text);
        Object.assign(open, { answerSeq: turn.seq, answer: pick ? (pick[1] ?? pick[2] ?? pick[3]).toUpperCase() : turn.text });
        // A concrete pick settles the probed zone and what "那块 / 流程" referred to.
        if (pick) s.opened.pinnedZones = [...new Set([...s.opened.pinnedZones, open.zone, ...GENERIC_ZONES].filter(Boolean))];
        s.opened.answers.push(open.options?.find((o) => o.label === open.answer)?.text ?? turn.text);
        return { ok: true, seq: turn.seq, kind: 'answer', probeId: open.id, answer: open.answer, remaining: remaining() };
      }
      const sense = senseIntent(turn.text, { planned });
      s.opened = { seq: turn.seq, sense, pinnedZones: [], answers: [], ...(sense.path === 'FAST' ? { fastPassSeq: turn.seq, fastPassWordId: turn.wordId ?? null } : {}) };
      [s.probes, s.hints] = [[], []];
      return { ok: true, seq: turn.seq, kind: 'demand', sense };
    },
    recon(snapshot) {
      s.hints = harvestHints(snapshot ?? {}, [s.opened?.sense?.text, ...(s.opened?.answers ?? [])].filter(Boolean).join('\n')).slice(0, 8);
      return { ok: true, hints: s.hints.slice(0, 5) };
    },
    probe({ options = null, dilemma = null } = {}) {
      const o = s.opened;
      if (!o) return { ok: false, reason: 'no-open-demand' };
      const left = o.fastPassSeq == null && o.sense.needsProbe ? remaining() : null;
      if (!left) return { ok: true, probe: null, reason: o.fastPassSeq != null ? 'fast-pass: ask nothing' : `path ${o.sense.path}: no probe` };
      if (left.unpinned < VAGUE_AT) return { ok: true, probe: null, reason: 'dark zones pinned' };
      if (s.probes.length >= MAX_PROBE_TURNS) return { ok: true, probe: null, reason: 'turn budget spent: draft the charter on the best reading' };
      const probe = composeProbe({ ...o.sense, probeKind: left.zones[0]?.kind === 'taste' ? 'ab-sample' : 'bad-case-dilemma' }, s.hints, { options, dilemma, zone: left.zones[0]?.zone ?? null });
      const lint = lintProbe(probe);
      if (!lint.ok) return { ok: false, reason: `probe-lint: ${lint.problems.join(', ')}`, probe, problems: lint.problems };
      probe.askedSeq = push({ seq: ++s.seq, role: 'agent', text: probe.prompt, ok: true }).seq;
      s.probes.push(probe);
      return { ok: true, probe };
    },
    draft(input = {}) {
      const c = Object.fromEntries(CHARTER_FIELDS.filter((k) => input[k] != null).map((k) => [k, Array.isArray(input[k]) ? input[k].map(String) : input[k]]));
      const id = String(input.id ?? `C-${charterDigest(c).slice(0, 8)}`);
      const prior = s.sealed.find((x) => x.id === id);
      if (prior) return { ok: false, reason: `charter-draft: ${id} is ${prior.status}; draft it under a new id` };
      const lint = lintCharter(c, { utterance: s.opened?.sense?.text, answers: s.opened?.answers, hints: s.hints.filter((h) => h.relevance > 0) });
      if (!lint.ok) return { ok: false, reason: `charter-lint: ${lint.problems.join(', ')}`, problems: lint.problems };
      s.pending = { ...c, id, status: 'draft', digest: lint.digest, draftedSeq: s.seq };
      return { ok: true, charterId: id, digest: lint.digest };
    },
    present(charterId) {
      const ch = s.pending;
      if (!ch || ch.id !== charterId) return { ok: false, reason: find(charterId) ? `charter-${find(charterId).status}: not the pending draft` : 'unknown-charter' };
      Object.assign(ch, { status: 'presented', presentedDigest: ch.digest, presentedSeq: push({ seq: ++s.seq, role: 'agent', text: `#${ch.digest.slice(0, 6)}`, ok: true }).seq });
      const [text, fast] = [renderCharter(ch), s.opened?.fastPassSeq];
      // An owner who already said "别问了直接干" for this demand is not asked again: admitted as assumed, once.
      if (fast != null && fast > s.high) return { ...admit(ch, 'assumed', { seq: fast, wordId: s.opened.fastPassWordId }), text, asked: false };
      return { ok: true, charterId: ch.id, status: 'presented', text, asked: true };
    },
    seal(charterId, seq) {
      const [turn, ch] = [s.turns.find((t) => t.seq === seq), find(charterId)];
      if (!turn) return { ok: false, kind: 'seal-refused', reason: seq <= s.high ? 'replay:word-already-consumed' : 'unknown-turn', charterId };
      return seal(ch, turn, Boolean(ch?.presentedSeq) && !s.turns.some((t) => isOwner(t) && t.seq > ch.presentedSeq && t.seq < seq));
    },
    revoke(charterId, seq) {
      const [ch, turn] = [find(charterId), s.turns.find((t) => t.seq === seq)];
      if (!ch || !turn || !isOwner(turn)) return { ok: false, reason: ch ? 'revoke-needs-an-authentic-owner-turn' : 'unknown-charter' };
      Object.assign(ch, { status: 'revoked', revokedSeq: turn.seq });
      return { ok: true, charterId: ch.id, status: 'revoked' };
    },
    gate: (plan, charterId = null) => gateDispatch(plan ?? {}, charterId ? find(charterId) : s.sealed.at(-1) ?? null),
    charter: (charterId) => (find(charterId) ? structuredClone(find(charterId)) : null),
    decision: (charterId) => (['sealed', 'assumed'].includes(find(charterId)?.status) ? charterDecision(find(charterId)) : null),
    snapshot: () => structuredClone(s),
  };
}
