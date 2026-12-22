// areteloop permission guard for its own subagents.
//
// It parses each shell command with a small quote-aware lexer, resolves wrappers
// (env, xargs, sh -c, ...), strips git global options, and then applies allowlists
// for read-only roles and a denylist of destructive operations for every role.
// It only ever denies; the user's permission rules decide everything else.

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, basename, dirname, resolve as resolvePath } from 'node:path'
import { git, mainRoot, runDir, readJSON, readJSONL, readCurrent, loadConfig, scratchOf, isInside, disclosureTerms, disclosedIn, SAFE_ID as SAFE_ID_RE } from './lib.mjs'

// Roles that must not change files or git state. The shipper may additionally publish.
export const READ_ONLY_ROLES = ['definer', 'planner', 'tester', 'reviewer', 'judge', 'shipper', 'recorder', 'roadmapper', 'scoper']
const EDIT_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']
const PROTECTED_BRANCHES = ['main', 'master', 'trunk', 'develop']
const WORKTREE_BRANCH = /^worktree-[A-Za-z0-9._-]+$/
const MAX_DEPTH = 3
// Roles that leave slow checks to the tester (see slowCheck).
// The definer, planner and scoper too (#70): they ran the whole browser and world suites to measure
// them, three times before any build; baseline measures project-wide checks, and they are given its times.
const LEAVE_SLOW_TO_TESTER = ['builder', 'simplifier', 'judge', 'definer', 'planner', 'scoper']
// Roles that may run a slow build (#64): a native build is how a builder sees the app it changes.
const MAY_BUILD = ['builder', 'simplifier']
const SLOW_SECONDS = 60

// ---------------------------------------------------------------------------
// Lexer: splits a command into segments of words, with redirections.
// ---------------------------------------------------------------------------

// `bodies`, when given, receives the [start, end) of each quoted heredoc's body: text the shell
// neither runs nor expands. An unquoted heredoc's body is skipped too, but the commands it runs
// (its command substitutions and backquotes) are lexed as commands.
export function lex(input, bodies) {
  const segments = []
  let seg = { words: [], redirs: [] }
  let word = null // { text, dynamic }
  let i = 0
  const s = String(input)
  const pendingHeredocs = []
  // Up to this index, `<<` is not a redirection: inside a comment, `(( ))` or `${ }` the shell reads
  // it as text or a shift. Reading it as a heredoc would skip the lines after it, which the shell runs.
  let noHeredocUntil = -1

  const endWord = () => {
    if (word) seg.words.push(word)
    word = null
  }
  const endSeg = () => {
    endWord()
    if (seg.words.length || seg.redirs.length) segments.push(seg)
    seg = { words: [], redirs: [] }
  }
  const add = (ch, dynamic = false) => {
    if (!word) word = { text: '', dynamic: false }
    word.text += ch
    if (dynamic) word.dynamic = true
  }
  const readWord = () => {
    // Reads one word starting at i (used for redirection targets).
    while (s[i] === ' ' || s[i] === '\t') i++
    let text = ''
    let dynamic = false
    while (i < s.length && !/[\s;&|()<>]/.test(s[i])) {
      const c = s[i]
      if (c === "'") {
        const end = s.indexOf("'", i + 1)
        if (end < 0) throw new Error('unterminated quote')
        text += s.slice(i + 1, end)
        i = end + 1
      } else if (c === '"') {
        i++
        while (i < s.length && s[i] !== '"') {
          if (s[i] === '\\' && i + 1 < s.length) { text += s[i + 1]; i += 2; continue }
          if (s[i] === '$' || s[i] === '`') dynamic = true
          text += s[i++]
        }
        if (s[i] !== '"') throw new Error('unterminated quote')
        i++
      } else if (c === '\\' && i + 1 < s.length) {
        text += s[i + 1]
        i += 2
      } else {
        if (c === '$' || c === '`') dynamic = true
        text += c
        i++
      }
    }
    return { text, dynamic }
  }

  while (i < s.length) {
    const c = s[i]
    // A comment runs to the end of the line. Its words are still lexed (a shell without comments
    // would run them), but a heredoc it seems to start is not one.
    if (c === '#' && !word) noHeredocUntil = Math.max(noHeredocUntil, s.indexOf('\n', i) < 0 ? s.length : s.indexOf('\n', i))
    // An arithmetic command, `(( ))`: a `<<` inside is a shift.
    if (c === '(' && s[i + 1] === '(' && !word) {
      const close = matchParen(s, i)
      if (s[close - 1] === ')' && matchParen(s, i + 1) === close - 1) noHeredocUntil = Math.max(noHeredocUntil, close)
    }
    // A parameter expansion, `${ }`: a `<<` inside is text. Its command substitutions are lexed as usual.
    if (c === '$' && s[i + 1] === '{') noHeredocUntil = Math.max(noHeredocUntil, matchBrace(s, i + 1))
    if (c === '\\' && s[i + 1] === '\n') { i += 2; continue }
    if (c === '\\' && i + 1 < s.length) { add(s[i + 1]); i += 2; continue }
    if (c === "'") {
      const end = s.indexOf("'", i + 1)
      if (end < 0) throw new Error('unterminated quote')
      add(s.slice(i + 1, end))
      i = end + 1
      continue
    }
    if (c === '"') {
      if (!word) word = { text: '', dynamic: false }
      i++
      while (i < s.length && s[i] !== '"') {
        if (s[i] === '\\' && i + 1 < s.length) { add(s[i + 1]); i += 2; continue }
        if (s[i] === '$' && s[i + 1] === '(') {
          // Command substitution inside quotes: lex its content as its own command.
          const close = substitution(s, i, segments)
          add('$(...)', true)
          i = close + 1
          continue
        }
        if (s[i] === '`') {
          const close = s.indexOf('`', i + 1)
          if (close < 0) throw new Error('unterminated backquote')
          for (const sub of lex(s.slice(i + 1, close))) segments.push(sub)
          add('`...`', true)
          i = close + 1
          continue
        }
        add(s[i], s[i] === '$')
        i++
      }
      if (s[i] !== '"') throw new Error('unterminated quote')
      i++
      continue
    }
    if (c === '$' && s[i + 1] === '(') {
      const close = substitution(s, i, segments)
      add('$(...)', true)
      i = close + 1
      continue
    }
    if (c === '`') {
      const close = s.indexOf('`', i + 1)
      if (close < 0) throw new Error('unterminated backquote')
      for (const sub of lex(s.slice(i + 1, close))) segments.push(sub)
      add('`...`', true)
      i = close + 1
      continue
    }
    if (c === '$') { add(c, true); i++; continue }
    if (c === '\n') {
      endSeg()
      i++
      // Skip heredoc bodies that started on the previous line.
      while (pendingHeredocs.length) {
        const { delim, strip, quoted } = pendingHeredocs.shift()
        const start = i
        let end = s.length
        while (i < s.length) {
          const nl = s.indexOf('\n', i)
          const line = s.slice(i, nl < 0 ? s.length : nl)
          const lineStart = i
          i = nl < 0 ? s.length : nl + 1
          if ((strip ? line.replace(/^\t+/, '') : line) === delim) { end = lineStart; break }
        }
        if (quoted) { if (bodies) bodies.push([start, end]) } else segments.push(...heredocCommands(s.slice(start, end)))
      }
      continue
    }
    if (c === ' ' || c === '\t') { endWord(); i++; continue }
    if (c === ';' || c === '|' || c === '(' || c === ')') { endSeg(); i++; continue }
    if (c === '&') {
      if (s[i + 1] === '>') { // &> file
        endWord()
        i += s[i + 2] === '>' ? 3 : 2
        seg.redirs.push({ op: '&>', target: readWord().text })
        continue
      }
      endSeg()
      i++
      continue
    }
    if (c === '>' || c === '<') {
      // A preceding all-digit word is a file descriptor, not an argument.
      if (word && /^\d+$/.test(word.text)) word = null
      endWord()
      let op = c
      i++
      if (c === '<' && s[i] === '<') {
        i++
        if (s[i] === '<') { i++; seg.redirs.push({ op: '<<<', target: readWord().text }); continue }
        if (i - 2 < noHeredocUntil) { add('<<'); i++; continue }
        const strip = s[i] === '-'
        if (strip) i++
        while (s[i] === ' ' || s[i] === '\t') i++
        const at = i
        const delim = readWord().text
        seg.redirs.push({ op: '<<', target: delim })
        // Any quoting of the delimiter makes the body plain text: no expansion, no command.
        pendingHeredocs.push({ delim, strip, quoted: /['"\\]/.test(s.slice(at, i)) })
        continue
      }
      if (s[i] === '>' || s[i] === '|') { op += s[i]; i++ }
      if (s[i] === '&') { // >&2, <&0
        i++
        seg.redirs.push({ op: op + '&', target: readWord().text })
        continue
      }
      seg.redirs.push({ op, target: readWord().text })
      continue
    }
    add(c)
    i++
  }
  endSeg()
  return segments
}

// Lexes the `$(` at `i` into `segments` and returns where it closes. `$(( ))` is arithmetic, not a
// command: only the command substitutions inside it run, so only they are lexed as commands
// (`$(( $(date +%s) - 1 ))` runs date). `$( (cmd) )` stays a command substitution of a subshell.
function substitution(s, i, segments) {
  const close = matchParen(s, i + 1)
  if (s[i + 2] === '(' && s[close - 1] === ')' && matchParen(s, i + 2) === close - 1) {
    for (const sub of arithmeticCommands(s.slice(i + 3, close - 1))) segments.push(sub)
  } else {
    for (const sub of lex(s.slice(i + 2, close))) segments.push(sub)
  }
  return close
}

// The commands an unquoted heredoc's body runs: its command substitutions and backquotes, wherever
// they are. Quotes there are plain characters, so they hide nothing; a backslash escapes the next one.
function heredocCommands(t) {
  const out = []
  for (let j = 0; j < t.length; j++) {
    if (t[j] === '\\') { j++; continue }
    if (t[j] === '$' && t[j + 1] === '(') { j = substitution(t, j, out); continue }
    if (t[j] === '`') {
      const end = t.indexOf('`', j + 1)
      if (end < 0) throw new Error('unterminated backquote in a heredoc')
      out.push(...lex(t.slice(j + 1, end)))
      j = end
    }
  }
  return out
}

// Finds the brace that closes the `{` of a `${` at `open`, skipping quotes, escapes and command
// substitutions the way matchParen does.
function matchBrace(s, open) {
  let depth = 0
  let j = open
  while (j < s.length) {
    const c = s[j]
    if (c === '\\') { j += 2; continue }
    if (c === "'") {
      const end = s.indexOf("'", j + 1)
      if (end < 0) throw new Error('unterminated quote')
      j = end + 1
      continue
    }
    if (c === '"') {
      j++
      while (j < s.length && s[j] !== '"') {
        if (s[j] === '\\') { j += 2; continue }
        if (s[j] === '$' && s[j + 1] === '(') { j = matchParen(s, j + 1) + 1; continue }
        j++
      }
      if (s[j] !== '"') throw new Error('unterminated quote')
      j++
      continue
    }
    if (c === '`') {
      const end = s.indexOf('`', j + 1)
      if (end < 0) throw new Error('unterminated backquote')
      j = end + 1
      continue
    }
    if (c === '$' && s[j + 1] === '(') { j = matchParen(s, j + 1) + 1; continue }
    if (c === '{') depth++
    else if (c === '}') { depth--; if (depth === 0) return j }
    j++
  }
  throw new Error('unterminated parameter expansion')
}

// The commands an arithmetic expression runs: its command substitutions and backquotes. Quotes are
// rare there and would hide where one ends, so they are refused.
function arithmeticCommands(t) {
  const out = []
  for (let j = 0; j < t.length; j++) {
    if (t[j] === '"' || t[j] === "'" || t[j] === '\\') throw new Error('quotes inside arithmetic expansion')
    if (t[j] === '$' && t[j + 1] === '(') { j = substitution(t, j, out); continue }
    if (t[j] === '`') {
      const end = t.indexOf('`', j + 1)
      if (end < 0) throw new Error('unterminated backquote')
      out.push(...lex(t.slice(j + 1, end)))
      j = end
    }
  }
  return out
}

// Finds the parenthesis that closes the one at `open`, the way the shell does:
// a parenthesis that is escaped, or inside quotes or backquotes, does not count,
// and a `$(` inside double quotes nests. The content is then lexed on its own, so
// finding the real end matters: ending early would hide part of the command.
function matchParen(s, open) {
  let depth = 0
  let j = open
  while (j < s.length) {
    const c = s[j]
    if (c === '\\') { j += 2; continue }
    if (c === "'") {
      const end = s.indexOf("'", j + 1)
      if (end < 0) throw new Error('unterminated quote')
      j = end + 1
      continue
    }
    if (c === '`') {
      const end = s.indexOf('`', j + 1)
      if (end < 0) throw new Error('unterminated backquote')
      j = end + 1
      continue
    }
    if (c === '"') {
      j++
      while (j < s.length && s[j] !== '"') {
        if (s[j] === '\\') { j += 2; continue }
        if (s[j] === '$' && s[j + 1] === '(') { j = matchParen(s, j + 1) + 1; continue }
        if (s[j] === '`') {
          const end = s.indexOf('`', j + 1)
          if (end < 0) throw new Error('unterminated backquote')
          j = end + 1
          continue
        }
        j++
      }
      if (s[j] !== '"') throw new Error('unterminated quote')
      j++
      continue
    }
    if (c === '(') depth++
    else if (c === ')') { depth--; if (depth === 0) return j }
    j++
  }
  throw new Error('unterminated command substitution')
}

// ---------------------------------------------------------------------------
// Literal variables
// ---------------------------------------------------------------------------

// Agents often name a directory once and use it after (`S=<scratch>; mkdir -p $S && cat > $S/log`).
// The guard cannot read a variable, so it refused such a path as unknown. expandLiterals replaces
// $NAME and ${NAME} with the value only where the shell certainly uses that value:
// - the assignment is a statement of its own at the top level, before any compound command, and
//   follows the start, `;` or a newline, or `&&` when everything after it runs only through `&&`;
// - its value is one plain word (a literal path), after the names assigned before it;
// - the name is not a shell variable with its own meaning (RANDOM, IFS);
// - the name appears nowhere else in the command except as $NAME or ${NAME}, and nothing
//   in the command can assign a variable it cannot see (eval, source, read, declare, trap and the like).
// Everything else is left as it is, and stays unknown.
// Shell variables whose value is not what was assigned (RANDOM, SECONDS) or that change how the shell
// reads the rest of the command (IFS, PATH, CDPATH).
const SHELL_VARIABLE = /^(IFS|PATH|path|CDPATH|cdpath|HOME|PWD|OLDPWD|ENV|BASH_ENV|ZDOTDIR|FPATH|fpath|SHELL|RANDOM|SRANDOM|SECONDS|LINENO|BASHPID|PPID|UID|EUID|GROUPS|HISTCMD|OPTIND|OPTARG|REPLY|EPOCHSECONDS|EPOCHREALTIME|PIPESTATUS|pipestatus|status|argv|ERRNO|TTYIDLE|FUNCNAME|GIT_.*|BASH.*|ZSH.*)$/
const PLAIN_VALUE = /^[A-Za-z0-9_./+,@%-]+$/
const ASSIGNS = new Set(['eval', 'source', '.', 'read', 'declare', 'typeset', 'export', 'local', 'readonly', 'let', 'mapfile', 'readarray', 'getopts', 'vared', 'unset', 'printf', 'trap'])
const COMPOUND = /^(if|then|else|elif|fi|do|done|while|until|for|foreach|repeat|select|case|esac|function|coproc|time|!|\{|\}|\(|\[\[)(\s|$)/

export function expandLiterals(command) {
  const s = String(command)
  let statements
  try { statements = topLevelStatements(s) } catch { return s }
  const assigned = []
  const values = new Map()
  for (let k = 0; k < statements.length; k++) {
    const st = statements[k]
    const text = st.text.trim()
    if (!text) continue
    if (COMPOUND.test(text)) break
    const before = k === 0 ? '' : statements[k - 1].sep
    const pairs = assignmentsOf(text)
    if (!pairs) continue
    const after = statements.slice(k).map(x => x.sep).filter(Boolean)
    const unconditional = before === '' || before === ';' || before === '\n' || (before === '&&' && after.every(x => x === '&&'))
    if (!unconditional || !(st.sep === '' || st.sep === ';' || st.sep === '\n' || st.sep === '&&')) break
    let ok = true
    const local = new Map(values)
    for (const [name, raw] of pairs) {
      const value = plainValue(raw, local)
      if (value === null || SHELL_VARIABLE.test(name)) { ok = false; break }
      local.set(name, value)
      assigned.push({ name, value, at: st.start, end: st.end })
    }
    if (!ok) break
    for (const [n, v] of local) values.set(n, v)
  }
  if (!assigned.length) return s
  // Anything that may assign a variable the guard cannot see turns this off.
  const bodies = []
  try {
    for (const seg of lex(s, bodies)) {
      const cmd = resolve(seg.words)
      if (cmd && ASSIGNS.has(cmd.prog) && (cmd.prog !== 'printf' || cmd.args.some(a => /^-v/.test(a.text)))) return s
    }
  } catch { return s }
  // Every other use of the name is $NAME or ${NAME} after its assignment, so a second assignment,
  // a function or alias that sets it, or ${NAME::=x} (zsh) turns it off.
  const usable = assigned.filter(a => onlyReadAfter(s, a, bodies))
  if (!usable.length) return s
  const start = Math.min(...usable.map(a => a.end))
  return s.slice(0, start) + substitute(s.slice(start), new Map(usable.map(a => [a.name, a.value])))
}

// NAME=value pairs when the whole statement is assignments, else null.
function assignmentsOf(text) {
  const words = text.split(/[ \t]+/)
  const pairs = []
  for (const w of words) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(w)
    if (!m) return null
    pairs.push([m[1], m[2]])
  }
  return pairs.length ? pairs : null
}

// The value of an assignment as one plain word, with names assigned before it filled in; null when
// it is anything else (a substitution, a glob, a space, an unknown variable).
function plainValue(raw, known) {
  let v = raw
  if (/^'[^']*'$/.test(v)) v = v.slice(1, -1)
  else {
    if (/^"[^"\\`]*"$/.test(v)) v = v.slice(1, -1)
    v = v.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)(?![A-Za-z0-9_[:])/g, (m, a, b) => (known.has(a || b) ? known.get(a || b) : m))
  }
  return PLAIN_VALUE.test(v) ? v : null
}

// True when NAME appears in the command only at its assignment and as $NAME or ${NAME} elsewhere: any
// other form may assign it. A use before the assignment is not substituted, so it does not matter.
// The body of a quoted heredoc is text the shell neither runs nor expands (`const S = 1` in a script
// written to a file), as the lexer found it.
function onlyReadAfter(s, a, bodies = []) {
  const re = new RegExp(`(?<![A-Za-z0-9_])${a.name}(?![A-Za-z0-9_])`, 'g')
  let m
  while ((m = re.exec(s))) {
    const i = m.index
    if (i >= a.at && i < a.end) continue // the assignment's own statement
    if (bodies.some(([from, to]) => i >= from && i < to)) continue
    const plain = s[i - 1] === '$' && !/[[:]/.test(s[i + a.name.length] || '')
    const braced = s.slice(i - 2, i) === '${' && s[i + a.name.length] === '}'
    if (!plain && !braced) return false
  }
  return true
}

// Replaces $NAME and ${NAME} where the shell expands them: not inside single quotes or $'...', and
// not after a backslash.
function substitute(t, values) {
  let out = ''
  let dq = false
  for (let i = 0; i < t.length; i++) {
    const c = t[i]
    if (c === '\\') { out += t.slice(i, i + 2); i++; continue }
    if (!dq && c === "'") {
      const end = t.indexOf("'", i + 1)
      if (end < 0) return out + t.slice(i)
      out += t.slice(i, end + 1)
      i = end
      continue
    }
    if (!dq && c === '$' && t[i + 1] === "'") {
      let j = i + 2
      while (j < t.length && t[j] !== "'") j += t[j] === '\\' ? 2 : 1
      out += t.slice(i, j + 1)
      i = j
      continue
    }
    if (c === '"') { dq = !dq; out += c; continue }
    if (c === '$') {
      const m = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/.exec(t.slice(i))
      const name = m && (m[1] || m[2])
      if (name && values.has(name)) { out += values.get(name); i += m[0].length - 1; continue }
    }
    out += c
  }
  return out
}

// Splits a command into its top-level statements, each with the separator that ends it
// (';', '&&', '||', '|', '&', a newline, or '' at the end) and where it starts and ends. From a
// heredoc on, the rest is one last statement, so nothing after it counts as an assignment.
function topLevelStatements(s) {
  const out = []
  let start = 0
  let depth = 0
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '\\') { i++; continue }
    if (c === "'") { const e = s.indexOf("'", i + 1); if (e < 0) throw new Error('quote'); i = e; continue }
    if (c === '"') {
      i++
      while (i < s.length && s[i] !== '"') { if (s[i] === '\\') i++; else if (s[i] === '$' && s[i + 1] === '(') i = matchParen(s, i + 1); i++ }
      if (i >= s.length) throw new Error('quote')
      continue
    }
    if (c === '`') { const e = s.indexOf('`', i + 1); if (e < 0) throw new Error('backquote'); i = e; continue }
    if (c === '<' && s[i + 1] === '<' && s[i + 2] !== '<') break // a heredoc: its body is not a statement
    if (c === '(') { depth++; continue }
    if (c === ')') { depth--; continue }
    if (depth > 0) continue
    let sep = ''
    if (c === ';' || c === '\n') sep = c
    else if (c === '&' && s[i + 1] === '&') sep = '&&'
    else if (c === '|' && s[i + 1] === '|') sep = '||'
    else if (c === '|') sep = '|'
    else if (c === '&' && s[i + 1] !== '>' && s[i - 1] !== '>') sep = '&'
    if (!sep) continue
    out.push({ text: s.slice(start, i), sep, start, end: i })
    i += sep.length - 1
    start = i + 1
  }
  out.push({ text: s.slice(start), sep: '', start, end: s.length })
  return out
}

// ---------------------------------------------------------------------------
// Command resolution
// ---------------------------------------------------------------------------

const WRAPPERS = new Set(['env', 'command', 'builtin', 'exec', 'nohup', 'time', 'nice', 'timeout', 'stdbuf', 'xargs', 'ionice', 'caffeinate', 'setsid', 'unbuffer', 'chronic', 'rlwrap'])
// Options of wrappers that take the next word as their value (timeout -s KILL, xargs -a list).
// The options that take the next word as their value, per wrapper, as its synopsis gives them (GNU
// and BSD): short letters, and long names. Each list must be exact: a flag read as taking a value
// hides the program after it (`caffeinate -d git push`), and a value read as a flag is taken for the
// program (`stdbuf -o L git push`). Wrappers without an entry take no valued options.
const WRAPPER_VALUES = {
  env: { short: 'uCSP', long: ['unset', 'chdir', 'split-string'] },
  exec: { short: 'a', long: [] },
  time: { short: 'of', long: ['output', 'format'] },
  nice: { short: 'n', long: ['adjustment'] },
  timeout: { short: 'sk', long: ['signal', 'kill-after'] },
  stdbuf: { short: 'ioe', long: ['input', 'output', 'error'] },
  xargs: { short: 'adEILnPsJRS', long: ['arg-file', 'delimiter', 'eof', 'max-lines', 'max-args', 'max-procs', 'max-chars', 'process-slot-var'] },
  ionice: { short: 'cnpPu', long: ['class', 'classdata', 'pid', 'pgid', 'uid'] },
  caffeinate: { short: 'tw', long: [] },
}
// Wrappers whose options are too many to list: with any option, the command is not read.
const UNLISTED_OPTIONS = new Set(['rlwrap'])

// How many of the following words an option of a wrapper takes: 1 when its last letter (or its long
// name, without `=`) takes a value; 0 when the value is attached (`-oL`, `--output=L`) or it is a flag.
// A word that is not an option (`LANG=C`, a number) takes none: read as letters, its last one could
// look like a valued option and hide the program after it (`env LANG=C git reset --hard`).
function valueWords(prog, opt) {
  const spec = WRAPPER_VALUES[prog]
  if (!spec || !opt.startsWith('-')) return 0
  if (opt.startsWith('--')) return !opt.includes('=') && spec.long.includes(opt.slice(2)) ? 1 : 0
  for (let i = 1; i < opt.length; i++) if (spec.short.includes(opt[i])) return i === opt.length - 1 ? 1 : 0
  return 0
}
// Programs that run a command given as their arguments through a shell (watch 'git push'), or
// once per input (parallel git push ::: origin): what they run is checked as a command line.
const COMMAND_RUNNERS = new Set(['watch', 'parallel', 'flock'])
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish'])

// Returns the effective program and its arguments, following wrappers. `env -C DIR` (GNU) runs the
// program in another directory: those directories are returned in `chdirs`, as cd would set them.
// `env -S STRING` splits STRING into a command: it is returned in `split` to be checked as one.
export function resolve(words) {
  let w = words.slice()
  const chdirs = []
  let split = null
  let xargs = false
  let replace = ''
  for (let guard = 0; guard < 10 && w.length; guard++) {
    while (w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0].text)) w.shift()
    if (!w.length) break
    const prog = basename(w[0].text)
    if (!WRAPPERS.has(prog)) break
    w.shift()
    // Skip the wrapper's own options and their values (nice -n 5, xargs -n 1). timeout's duration is
    // its first word after them, whatever its form (10, 0.5, 1.5m, $D), and is taken below.
    // Only env takes variables (env X=1 git ...); after any other wrapper `X=1` is its program, or timeout's duration.
    while (w.length && (w[0].text.startsWith('-') || (prog !== 'timeout' && /^\d+[smhd]?$/.test(w[0].text)) || (prog === 'env' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0].text)))) {
      const word = w.shift()
      const opt = word.text
      if (prog === 'env') {
        if ((opt === '-C' || opt === '--chdir') && w.length) { chdirs.push(w.shift()); continue }
        if (opt.startsWith('--chdir=')) { chdirs.push({ text: opt.slice('--chdir='.length), dynamic: word.dynamic }); continue }
        if (/^-C./.test(opt)) { chdirs.push({ text: opt.slice(2), dynamic: word.dynamic }); continue }
        if ((opt === '-S' || opt === '--split-string') && w.length) { split = w.shift(); break }
        if (opt.startsWith('--split-string=')) { split = { text: opt.slice('--split-string='.length), dynamic: word.dynamic }; break }
        if (/^-[a-zA-Z]*S./.test(opt)) { split = { text: opt.slice(opt.indexOf('S') + 1), dynamic: word.dynamic }; break }
      }
      if (prog === 'xargs' && (opt === '-I' || opt === '--replace') && w.length) { replace = w[0].text; xargs = true }
      else if (prog === 'xargs' && (/^-I./.test(opt) || opt.startsWith('--replace='))) { replace = opt.startsWith('-I') ? opt.slice(2) : opt.slice('--replace='.length); xargs = true }
      else if (prog === 'xargs' && (opt === '-i' || opt === '--replace')) { replace = '{}'; xargs = true }
      if (UNLISTED_OPTIONS.has(prog)) throw new Error(`options of ${prog} cannot be read safely`)
      if (valueWords(prog, opt) && w.length) w.shift()
    }
    if (prog === 'timeout' && !split && w.length) w.shift()
    if (prog === 'xargs') xargs = true
    if (split) break
  }
  if (split) return { prog: 'env', progWord: split, args: w, chdirs, split }
  if (!w.length) return null
  let args = w.slice(1)
  // xargs adds what it reads to the command, or puts it where the replace string is: words no one
  // can read from the command line (`xargs -I{} git -C {} commit`, `... | xargs git -C`).
  if (xargs && replace) args = args.map(a => (a.text.includes(replace) ? { text: a.text, dynamic: true } : a))
  else if (xargs) args = [...args, { text: '', dynamic: true, input: true }]
  return { prog: basename(w[0].text), progWord: w[0], args, chdirs }
}

// ---------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------

export function decide(input) {
  const agentType = String(input.agent_type || '')
  if (!agentType.startsWith('areteloop:')) return null
  const role = agentType.slice('areteloop:'.length)
  const tool = input.tool_name
  const cwd = input.cwd || process.cwd()
  const ti = input.tool_input || {}

  if (EDIT_TOOLS.includes(tool) || tool === 'Bash') {
    const moved = movedShell(cwd)
    if (moved) return deny(moved)
  }
  if (EDIT_TOOLS.includes(tool)) {
    if (READ_ONLY_ROLES.includes(role)) return deny(`areteloop ${role} is read-only and cannot use ${tool}`)
    const path = String(ti.file_path || ti.notebook_path || '')
    if (touchesState(path)) return deny('areteloop run state is written only by the plugin')
    if (touchesConfig(path)) return deny('areteloop configuration is written only by the user')
    if (/(^|\/)\.git(\/|$)/.test(path)) return deny('areteloop agents do not edit files inside .git')
    if (path && outsideRepository(path, cwd, writableRoots({ cwd, run: undefined }))) return deny(`areteloop ${role} edits only files inside the repositories this run may change; put anything else in the run's scratch directory`)
    return null
  }
  if (tool !== 'Bash') return null
  const ctx = { role, cwd, readOnly: READ_ONLY_ROLES.includes(role), run: undefined, command: String(ti.command || ''), dirs: [cwd], unknownDir: false }
  const waits = selfMatchingWait(ctx.command)
  if (waits) return deny(`areteloop blocked this command: this wait loop would never end. \`${waits}\` matches the full command line of the shell running this loop, and that line contains the same text. Wait for the background task's completion notice, or keep its PID (\`$!\`) and use \`wait <pid>\` or \`kill -0 <pid>\`; a bracketed pattern (\`[p]laywright test\`) or \`pgrep -x\` also works.`)
  if (LEAVE_SLOW_TO_TESTER.includes(role)) {
    const slow = slowChecks(ctx.command, cwd, ctx)
    const suite = slow.find(s => !s.build)
    if (suite) return deny(`areteloop leaves the slow check "${suite.name}" to the tester, which runs it in full after you. Run only the part that covers what you changed (one spec file or test name), or the fast checks.`)
    if (slow.length && !MAY_BUILD.includes(role)) return deny(`areteloop leaves the slow build "${slow[0].name}" to the tester; look at the app the tester built and installed.`)
    if (slow.length && inLane(cwd)) return deny(`areteloop does not run the slow build "${slow[0].name}" in a parallel worktree lane: lanes share one device and start without the generated native project. The tester builds once the lanes are merged; make your change and run the fast checks.`)
  }
  let why
  try {
    why = checkCommand(expandLiterals(String(ti.command || '')), ctx, 0)
  } catch (e) {
    why = `the command could not be parsed safely (${e.message})`
  }
  return why ? deny(`areteloop blocked this command: ${why}`) : null
}

// In a run with registered repositories, a command a writing role runs must not write into a
// repository the run may not change: a read-only one, or one not registered. git commands are
// checked by checkGit; this covers files named on the command line (redirections, and the paths of
// rm, cp, mv, tee, sed -i and the like). Paths from variables (other than a literal one the command
// sets itself, see expandLiterals) and scripts' own writes cannot be
// read here: the hook compares the repositories after each answer (hook.mjs screenReadOnly).
const FILE_WRITERS = new Set(['rm', 'rmdir', 'mv', 'cp', 'ln', 'truncate', 'unlink', 'shred', 'dd', 'tee', 'install', 'rsync', 'chmod', 'chown', 'touch', 'mkdir', 'sed', 'perl', 'ruby', 'patch'])
function writesElsewhere(seg, cmd, ctx) {
  const run = activeRun(ctx.cwd, ctx)
  if (!run || !Array.isArray(run.repos)) return ''
  const paths = seg.redirs.filter(r => ['>', '>>', '>|', '&>', '&>>'].includes(r.op)).map(r => r.target)
  if (cmd && FILE_WRITERS.has(cmd.prog)) {
    const words = cmd.args.filter(w => !w.dynamic).map(w => w.text)
    const plain = words.filter(t => t && !t.startsWith('-'))
    if (['cp', 'install', 'rsync', 'ln'].includes(cmd.prog)) {
      const t = words.findIndex(x => x === '-t' || x === '--target-directory')
      const attached = words.find(x => x.startsWith('--target-directory='))
      paths.push(t >= 0 && words[t + 1] ? words[t + 1] : attached ? attached.split('=')[1] : plain[plain.length - 1])
    } else if (cmd.prog === 'dd') paths.push(...words.filter(x => x.startsWith('of=')).map(x => x.slice(3)))
    else if (['sed', 'perl', 'ruby'].includes(cmd.prog)) { if (words.some(x => /^-[a-zA-Z]*i/.test(x) || x.startsWith('--in-place'))) paths.push(...plain) }
    else if (cmd.prog === 'patch') { const d = words.findIndex(x => x === '-d' || x === '--directory' || x === '-o' || x === '--output'); paths.push(...(d >= 0 && words[d + 1] ? [words[d + 1]] : plain)) }
    else paths.push(...plain)
  }
  const roots = writableRoots(ctx)
  for (const p of paths.filter(Boolean)) {
    if (isStreamDevice(p) || /^&?\d+$/.test(p) || inScratch(p, ctx)) continue
    const places = p === '~' || p.startsWith('~/') ? [join(homedir(), p.slice(2))] : ctx.dirs.map(d => resolvePath(d, p))
    for (const full of places) {
      const base = existingAncestor(full)
      const there = mainRoot(isDirectory(base) ? base : dirname(base))
      if (!there || roots.includes(realOf(there))) continue
      const ro = run.repos.find(r => !r.primary && r.access !== 'read-write' && typeof r.root === 'string' && realOf(r.root) === realOf(there))
      return ro
        ? `repository "${ro.id}" is read-only for this run, and ${p} is inside it`
        : `${p} is inside ${there}, a repository this run may not change; it may change only ${roots.join(', ')}`
    }
  }
  return ''
}

function isDirectory(p) {
  try { return statSync(p).isDirectory() } catch { return false }
}

// A word as the shell would read it back, quoted.
function quoteWord(t) {
  return `'${String(t).replace(/'/g, `'\\''`)}'`
}

// The command line watch, parallel or flock runs: '' when it runs none, null when it cannot be read
// from the command (a part from a variable, or parallel reading its commands from input). What
// parallel fills in ({} or appended input) is a word from a variable.
const RUNNER_VALUED = {
  watch: new Set(['-n', '--interval', '-q', '--equexit']),
  parallel: new Set(['-j', '--jobs', '-P', '-S', '--sshlogin', '-a', '--arg-file', '--delay', '--timeout', '--joblog', '--results', '--tmpdir', '-N', '-n', '--colsep', '-C', '-d', '--delimiter', '-I', '--load', '--memfree', '--retries', '--tagstring', '--workdir', '--wd', '-E']),
  flock: new Set(['-w', '--wait', '--timeout', '-E', '--conflict-exit-code']),
}
function commandOfRunner(prog, args) {
  const valued = RUNNER_VALUED[prog]
  let i = 0
  while (i < args.length && args[i].text.startsWith('-') && !(prog === 'flock' && ['-c', '--command'].includes(args[i].text))) {
    if (valued.has(args[i].text)) i++
    i++
  }
  let words = args.slice(i)
  if (prog === 'flock') {
    words = words.slice(1) // the lock file or descriptor
    if (words.length && ['-c', '--command'].includes(words[0].text)) words = words.slice(1, 2)
  }
  if (prog === 'parallel') {
    const end = words.findIndex(x => /^::::?\+?$/.test(x.text))
    // No command: each input is one (parallel ::: 'git push'), or they come from standard input.
    if (end === 0) return words[0].text === ':::' && words.length > 1 && !words.slice(1).some(x => x.dynamic || /^::::?\+?$/.test(x.text)) ? words.slice(1).map(x => x.text).join(' ; ') : null
    if (!words.length) return null
    if (end > 0) words = words.slice(0, end)
  }
  if (!words.length) return ''
  if (words.some(x => x.dynamic)) return null
  const line = words.map(x => x.text).join(' ')
  if (prog !== 'parallel') return line
  return /\{[^}]*\}/.test(line) ? line.replace(/\{[^}]*\}/g, '"$ARETELOOP_INPUT"') : `${line} "$ARETELOOP_INPUT"`
}

function checkCommand(command, ctx, depth) {
  if (depth > MAX_DEPTH) return 'commands nested this deeply are not allowed'
  const segs = lex(command)
  noteDirectories(segs, ctx)
  if (segs.some(s => s.words.some(w => GIT_ENV.test(w.text)))) ctx.gitEnv = true
  for (const seg of segs) {
    const why = checkSegment(seg, ctx, depth)
    if (why) return why
  }
  return ''
}

function checkSegment(seg, ctx, depth) {
  const all = seg.words.map(w => w.text).concat(seg.redirs.map(r => r.target))
  if (all.some(touchesState)) return 'areteloop run state is written only by the plugin'
  if (writesConfig(seg)) return 'areteloop configuration is written only by the user'
  if (all.some(t => /dangerously|bypassPermissions/i.test(t))) return 'permission bypass is not allowed'

  if (ctx.readOnly) {
    for (const r of seg.redirs) {
      const writes = ['>', '>>', '>|', '&>'].includes(r.op)
      if (writes && !isStreamDevice(r.target) && !inScratch(r.target, ctx)) return `the ${ctx.role} is read-only and cannot redirect output into files${scratchHint(ctx)}`
    }
  }

  const cmd = resolve(seg.words)
  if (!ctx.readOnly) {
    const why = writesElsewhere(seg, cmd, ctx)
    if (why) return why
  }
  if (!cmd) return ''
  const { prog, progWord, args } = cmd
  if (progWord.dynamic) return 'commands whose program comes from a variable are not allowed'
  if (cmd.split) return checkCommand([cmd.split.text, ...args.map(x => x.text)].join(' '), ctx, depth + 1)
  const a = args.map(x => x.text)

  if (SHELLS.has(prog)) {
    const ci = a.findIndex(x => /^-[a-z]*c[a-z]*$/.test(x))
    if (ci >= 0 && a[ci + 1] !== undefined) return checkCommand(a[ci + 1], ctx, depth + 1)
    return '' // running a script file or stdin: its contents are not analyzed (documented limitation)
  }
  if (prog === 'eval') return checkCommand(a.join(' '), ctx, depth + 1)
  if (COMMAND_RUNNERS.has(prog)) {
    const run = commandOfRunner(prog, args)
    if (run === null) return `${prog} with a command the guard cannot read is not allowed`
    if (run) return checkCommand(run, ctx, depth + 1)
  }
  if (prog === 'find') {
    // find -exec runs its command once per file found, with the file in place of {} and, for
    // -execdir, in the file's directory: neither can be read from the command line.
    for (let i = 0; i < a.length; i++) {
      if (!['-exec', '-execdir', '-ok', '-okdir'].includes(a[i])) continue
      let j = i + 1
      while (j < a.length && a[j] !== ';' && a[j] !== '+') j++
      const sub = args.slice(i + 1, j).map(x => (x.dynamic || x.text.includes('{}') ? '"$ARETELOOP_FOUND"' : quoteWord(x.text))).join(' ')
      const inner = { ...ctx, dirs: ctx.dirs.slice(), unknownDir: ctx.unknownDir || a[i].endsWith('dir') }
      const why = sub && checkCommand(sub, inner, depth + 1)
      if (why) return why
      i = j
    }
  }
  if (prog === 'sudo' || prog === 'doas' || prog === 'su') return 'privilege escalation is not allowed'

  if (prog === 'git') return checkGit(args, ctx)
  if (prog === 'gh') return checkGh(a, ctx)

  if (['npm', 'pnpm', 'yarn', 'bun'].includes(prog) && a[0] === 'publish') return 'publishing packages is not allowed'
  if (['cargo', 'poetry', 'gem', 'twine'].includes(prog) && ['publish', 'push', 'upload'].includes(a[0])) return 'publishing packages is not allowed'
  if (['kubectl', 'helm', 'terraform', 'pulumi', 'vercel', 'netlify', 'flyctl', 'fly', 'wrangler', 'serverless', 'sls'].includes(prog) &&
      a.some(x => ['apply', 'deploy', 'destroy', 'up', 'delete', 'publish', 'install', 'upgrade', 'rollback'].includes(x))) {
    return 'deployments are not allowed'
  }

  if (prog === 'rm' && a.some(x => /^(\/|~|~\/|\$HOME|\.\.?|\.\.?\/|\.git\/?|\*|\/\*|~\/\*)$/.test(x))) {
    return 'deleting the repository, home or root is not allowed'
  }

  if (ctx.readOnly) {
    // tee only to the terminal streams writes no file, so verification pipelines may use it.
    if (prog === 'tee' && a.filter(x => !x.startsWith('-')).every(isStreamDevice)) return ''
    if (['rm', 'rmdir', 'mv', 'cp', 'ln', 'truncate', 'unlink', 'shred', 'dd', 'tee', 'install', 'patch', 'rsync', 'chmod', 'chown', 'touch'].includes(prog)) {
      if (writesOnlyScratch(prog, args, ctx)) return ''
      if (prog === 'mv' && movesNewFilesToScratch(args, ctx)) return ''
      return `the ${ctx.role} is read-only and cannot run ${prog}${scratchHint(ctx)}`
    }
    if (prog === 'sed' && a.some(x => /^-[a-zA-Z]*i/.test(x) || x.startsWith('--in-place'))) return `the ${ctx.role} is read-only and cannot edit files`
    if (['perl', 'ruby'].includes(prog) && a.some(x => /^-[a-zA-Z]*i/.test(x))) return `the ${ctx.role} is read-only and cannot edit files`
    if (prog === 'find' && a.some(x => ['-delete', '-fprint', '-fprintf', '-fls'].includes(x))) return `the ${ctx.role} is read-only and cannot delete files`
    if (['npm', 'pnpm', 'yarn', 'bun'].includes(prog) && ['install', 'i', 'add', 'remove', 'rm', 'uninstall', 'update', 'up', 'upgrade', 'ci', 'link', 'unlink', 'prune', 'dedupe'].includes(a[0])) {
      return `the ${ctx.role} cannot change dependencies`
    }
    if (['pip', 'pip3', 'uv', 'poetry', 'gem', 'cargo', 'go', 'brew', 'apt', 'apt-get'].includes(prog) && ['install', 'add', 'remove', 'uninstall', 'get', 'sync'].includes(a[0])) {
      return `the ${ctx.role} cannot change dependencies`
    }
  }
  return ''
}

// ---------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------

const GIT_READ = new Set(['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'ls-tree', 'blame', 'grep', 'merge-base', 'describe', 'cat-file', 'rev-list', 'shortlog', 'show-ref', 'for-each-ref', 'name-rev', 'diff-tree', 'diff-files', 'diff-index', 'count-objects', 'version', 'help', 'var', 'check-ignore', 'whatchanged'])

export function parseGit(args) {
  const globals = []
  const dirs = []
  // Each -c setting (null when it comes from a variable); see dangerousConfig.
  const configs = []
  let k = 0
  while (k < args.length) {
    const t = args[k].text
    if (['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env'].includes(t)) {
      globals.push(t)
      if (t === '-C') dirs.push(args[k + 1] && !args[k + 1].dynamic ? args[k + 1].text : null)
      if (t === '-c') configs.push(args[k + 1] && !args[k + 1].dynamic ? args[k + 1].text : null)
      k += 2
      continue
    }
    if (/^-c.+/.test(t)) { globals.push('-c'); configs.push(args[k].dynamic ? null : t.slice(2)); k++; continue }
    if (/^--(git-dir|work-tree|namespace|exec-path|config-env)=/.test(t) || /^-C.+/.test(t)) { globals.push(t.split('=')[0]); k++; continue }
    if (['--no-pager', '-p', '--paginate', '--bare', '--no-replace-objects', '--literal-pathspecs', '--no-optional-locks', '-P', '--no-lazy-fetch'].includes(t)) { k++; continue }
    if (t === '--version' || t === '--help' || t === '-h') return { globals, dirs, configs, sub: 'version', subWord: args[k], rest: [] }
    break
  }
  const subWord = args[k]
  return { globals, dirs, configs, sub: subWord ? subWord.text : '', subWord, rest: args.slice(k + 1).map(w => w.text) }
}

// Settings that run a program, add a command, or point git at other files: with `git -c` they
// would let one command do what the guard refuses, for example an alias that commits elsewhere.
const DANGEROUS_CONFIG = /^(alias\.|include\.|includeif\.|core\.(worktree|hookspath|fsmonitor|sshcommand|gitproxy|askpass|editor|pager|alternaterefscommand|attributesfile|excludesfile)$|credential\.|url\.|http\.|remote\.|protocol\.|uploadpack\.|receivepack\.|filter\.|diff\..*\.(textconv|command)$|merge\..*\.driver$|sequence\.editor$|gpg\.|ssh\.|safe\.)/i

function checkGit(args, ctx) {
  const { globals, dirs, configs, sub, subWord, rest } = parseGit(args)
  // `xargs git -C` takes the directory and the subcommand from its input.
  if (!sub) return args.some(a => a.input) && !ctx.readOnly ? 'git with its subcommand from input is not allowed' : ''
  if (subWord.dynamic) return 'git subcommands from variables are not allowed'
  if (globals.includes('--config-env')) return 'git --config-env is not allowed'
  for (const c of configs) {
    if (c === null) return 'git -c with a setting from a variable is not allowed'
    if (DANGEROUS_CONFIG.test(c.split('=')[0])) return `git -c ${c.split('=')[0]} is not allowed`
  }
  const has = (...flags) => rest.some(x => flags.includes(x))
  const shortFlag = letter => rest.some(x => new RegExp(`^-[a-zA-Z]*${letter}[a-zA-Z]*$`).test(x))

  // Destructive or out-of-scope for every role.
  // Listing tags reads; every other form of git tag creates, moves or deletes one.
  if (sub === 'tag' && listsTags(rest)) return ''
  // Listing and showing stashes reads (a judge checked \`git stash list\` in a real run); every other form changes them.
  if (sub === 'stash' && ['list', 'show'].includes(rest[0])) return ''
  if (['send-pack', 'receive-pack', 'filter-branch', 'filter-repo', 'replace', 'rebase', 'update-ref', 'fast-import', 'stash', 'tag', 'switch', 'request-pull', 'archive'].includes(sub)) {
    return `git ${sub} is not allowed`
  }
  if (sub === 'reflog' && has('expire', 'delete')) return 'deleting the reflog is not allowed'
  if (sub === 'gc' && rest.some(x => x.startsWith('--prune'))) return 'pruning objects is not allowed'
  if (sub === 'reset' && has('--hard', '--merge', '--soft')) return `git reset ${rest.find(x => ['--hard', '--merge', '--soft'].includes(x))} is not allowed`
  if (sub === 'clean' && (shortFlag('f') || has('--force'))) return 'git clean --force deletes untracked files'
  if (sub === 'config' && !rest.some(x => ['--get', '--get-all', '--get-regexp', '--list', '-l', '--show-origin'].includes(x))) return 'changing git configuration is not allowed'
  if (sub === 'remote' && rest.length && !['-v', '--verbose', 'get-url', 'show'].includes(rest[0])) return 'changing git remotes is not allowed'
  if (sub === 'worktree' && rest[0] === 'remove' && (shortFlag('f') || has('--force'))) return 'force-removing a worktree is not allowed'
  if (sub === 'worktree' && ['add', 'move', 'prune', 'lock', 'unlock', 'repair'].includes(rest[0])) return `git worktree ${rest[0]} is not allowed`
  if (sub === 'branch') {
    // A lane applied with cherry-pick (#68) is not merged in git's sense, so -d refuses it; -D is
    // allowed for worktree-* branches whose every commit has an equal patch on HEAD (`git cherry`).
    if (has('-D') && !ctx.readOnly && pickedWorktreeBranches(rest, ctx)) return ''
    // Short flags count inside bundles too: git takes `-Dq` as `-D -q`.
    if (['D', 'f', 'm', 'M', 'c', 'C', 'u'].some(shortFlag) || has('--force', '--copy', '--move', '--set-upstream-to', '--unset-upstream', '--edit-description')) return 'renaming, copying, forcing or force-deleting branches is not allowed'
    if (shortFlag('d') || has('--delete')) {
      const names = rest.filter(x => !x.startsWith('-'))
      if (!names.length || !names.every(n => WORKTREE_BRANCH.test(n))) return 'agents may only delete their own merged worktree-* branches'
    }
  }
  if (sub === 'checkout') {
    if (shortFlag('f') || has('--force', '-b', '-B', '--orphan', '--detach', '--ours', '--theirs')) return 'this form of git checkout is not allowed'
    const dd = rest.indexOf('--')
    if (dd < 0) return 'switching branches is not allowed; use git restore <path> to restore a file'
    if (rest.slice(dd + 1).some(isBulkPath) || dd === rest.length - 1) return 'discarding changes in bulk is not allowed'
  }
  if (sub === 'restore') {
    const paths = rest.filter(x => !x.startsWith('-'))
    if (!paths.length || paths.some(isBulkPath)) return 'discarding changes in bulk is not allowed'
  }
  if (sub === 'commit' && (has('--no-verify') || shortFlag('n'))) return 'skipping git hooks is not allowed'
  if (sub === 'commit' && has('--amend')) {
    const targets = repoTargets(dirs, ctx)
    const why = targets.length === 1 ? amendBlocker(rest, ctx, targets[0]) : 'amending a commit with a git -C that may name several places is not allowed'
    if (why) return why
  }
  if (rest.includes('--no-verify')) return 'skipping git hooks is not allowed'

  if (sub === 'push') return publishBlocker(ctx, ['git', 'push', ...rest], globals)

  if (changesRepository(sub, rest)) {
    const why = targetBlocker(globals, dirs, ctx)
    if (why) return why
  }

  if (ctx.readOnly) {
    if (GIT_READ.has(sub)) return ''
    if (sub === 'clone' && cloneIntoScratch(rest, ctx)) return ''
    if ((sub === 'restore' || sub === 'checkout') && restoresChangedFiles(sub, rest, ctx, dirs)) return ''
    if (sub === 'branch' && rest.every(x => x.startsWith('-') || x === 'HEAD')) return ''
    if (sub === 'config' || sub === 'remote' || (sub === 'worktree' && rest[0] === 'list')) return ''
    return `the ${ctx.role} is read-only and cannot run git ${sub}`
  }

  if (['commit', 'merge', 'revert', 'cherry-pick', 'am', 'apply', 'pull'].includes(sub)) {
    // git -C is how an agent commits in another repository of the run (Claude Code does not run
    // `cd <repo> && git commit` unattended); targetBlocker has checked every place it may name.
    if (globals.some(g => ['--git-dir', '--work-tree'].includes(g))) return `git ${sub} with --git-dir or --work-tree is not allowed`
    if (sub === 'pull') return 'git pull is not allowed'
    if (sub === 'commit') {
      const why = coAuthorBlocker(rest, ctx, repoTargets(dirs, ctx)[0]) || disclosureBlocker(rest, ctx, repoTargets(dirs, ctx))
      if (why) return why
    }
    for (const dir of repoTargets(dirs, ctx)) {
      const why = commitBlocker(dir, ctx)
      if (why) return why
    }
    return ''
  }
  return ''
}

// ---------------------------------------------------------------------------
// Which repository a command changes
// ---------------------------------------------------------------------------
//
// The hook's cwd is where the agent's shell starts, not necessarily where a git command runs:
// `cd ../other && git commit` or `GIT_DIR=../other/.git git commit` change another repository.
// The guard collects every directory a command may cd into (in any order, inside subshells or
// not, so it over-approximates) and requires every git command that changes something to stay in
// the run's repository. When it cannot tell where a command runs, it denies.

// An assignment word (`GIT_DIR=x git ...`, `export GIT_DIR=x`, `env GIT_DIR=x ...`), not text that mentions one.
const GIT_ENV = /^(GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_COMMON_DIR|GIT_OBJECT_DIRECTORY|GIT_NAMESPACE|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+|CDPATH)=/
const MAX_DIRS = 16

function noteDirectories(segs, ctx) {
  for (const seg of segs) {
    const cmd = resolve(seg.words)
    for (const c of (cmd && cmd.chdirs) || []) {
      if (c.dynamic) ctx.unknownDir = true
      else addDirectories(ctx, c.text)
    }
    if (!cmd || !['cd', 'pushd', 'popd'].includes(cmd.prog)) continue
    const args = cmd.args.filter(w => !['-P', '-L', '-e', '-@', '--'].includes(w.text))
    if (cmd.prog === 'popd' || args.length > 1 || (args[0] && (args[0].dynamic || args[0].text === '-' || /^[+-]\d+$/.test(args[0].text)))) {
      ctx.unknownDir = true
      continue
    }
    addDirectories(ctx, args.length ? args[0].text : '~')
  }
}

function addDirectories(ctx, t) {
  const next = t === '~' || t.startsWith('~/') ? [join(homedir(), t.slice(2))] : ctx.dirs.map(d => resolvePath(d, t))
  for (const d of next) if (!ctx.dirs.includes(d)) ctx.dirs.push(d)
  if (ctx.dirs.length > MAX_DIRS) ctx.unknownDir = true
}

// Every directory a git command may run in: each place the shell may be, then each -C in turn.
function gitTargets(cdirs, ctx) {
  let out = ctx.dirs.slice()
  for (const c of cdirs) out = out.map(d => (c === null ? null : resolvePath(d, c)))
  return out
}

function changesRepository(sub, rest) {
  if (GIT_READ.has(sub) || ['init', 'clone', 'version', 'help', 'config', 'remote'].includes(sub)) return false
  if (sub === 'worktree' && rest[0] === 'list') return false
  if (sub === 'branch' && rest.every(x => x.startsWith('-') && !/^-[a-zA-Z]*[dDmMcCfu]/.test(x) && !['--delete', '--force', '--move', '--copy', '--set-upstream-to', '--unset-upstream', '--edit-description'].includes(x))) return false
  return true
}

function targetBlocker(globals, cdirs, ctx) {
  if (globals.some(g => ['--git-dir', '--work-tree'].includes(g))) return 'git commands that change something may not use --git-dir or --work-tree'
  if (ctx.gitEnv) return 'git commands that change something may not run with GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE or CDPATH set'
  if (ctx.unknownDir) return 'the guard cannot tell which directory this git command runs in; run it without cd, or cd to a literal path'
  const targets = gitTargets(cdirs, ctx)
  if (targets.length === 1 && targets[0] === ctx.cwd) return ''
  const own = mainRoot(ctx.cwd)
  if (!own) return ''
  const roots = writableRoots(ctx)
  for (const t of targets) {
    if (t === null) return 'git -C with a path from a variable is not allowed for commands that change something'
    // A place in no repository at all is harmless: git refuses to run there. Collecting every
    // directory in any order produces such places (`cd web && ... && cd ..` also yields the
    // directory above the repository), and refusing them would refuse ordinary commands.
    const there = mainRoot(existingAncestor(t))
    if (there && !roots.includes(realOf(there))) {
      return roots.length > 1
        ? `this git command would change a repository this run may not change; it may change only ${roots.join(', ')}`
        : `this git command would change a repository other than the one this run works in (${own})`
    }
  }
  return ''
}

// The repositories (real paths) git commands and edits may change: the run's own and, in a run with
// several repositories, each writable one that has its run branch.
function writableRoots(ctx) {
  const own = mainRoot(ctx.cwd)
  const roots = own ? [realOf(own)] : []
  for (const r of participantsOf(activeRun(ctx.cwd, ctx))) roots.push(r.root)
  return roots
}

function participantsOf(run) {
  return ((run && run.repos) || []).filter(r => !r.primary && r.access === 'read-write' && typeof r.runBranch === 'string' && typeof r.root === 'string')
}

// The writable repository of the run that a directory belongs to, if it is not the run's own.
function participantAt(dir, ctx) {
  const there = mainRoot(existingAncestor(dir))
  if (!there) return null
  const real = realOf(there)
  return participantsOf(activeRun(ctx.cwd, ctx)).find(r => r.root === real) || null
}

function realOf(p) {
  try { return realpathSync(p) } catch { return p }
}

// The places in the run's repository where a git command may run, for the branch check: the
// nearest existing directory of each (a directory the same command creates does not exist yet).
function repoTargets(cdirs, ctx) {
  const roots = mainRoot(ctx.cwd) ? writableRoots(ctx) : null
  const out = []
  for (const t of gitTargets(cdirs, ctx)) {
    if (t === null) continue
    const d = existingAncestor(t)
    const there = mainRoot(d)
    if (roots && !(there && roots.includes(realOf(there)))) continue
    if (!out.includes(d)) out.push(d)
  }
  return out.length ? out : [ctx.cwd]
}

function existingAncestor(p) {
  let d = p
  while (!existsSync(d) && dirname(d) !== d) d = dirname(d)
  return d
}

// True when a file path resolves, after symbolic links, outside the repository the agent works in.
function outsideRepository(path, cwd, roots) {
  if (!mainRoot(cwd)) return false
  const full = resolvePath(cwd, path)
  const base = existingAncestor(full)
  let real
  try { real = join(realpathSync(base), full.slice(base.length)) } catch { return true }
  return !roots.some(r => real === r || real.startsWith(r + '/'))
}

// A pattern counts only after -l or --list; anything else may name a tag to create.
function listsTags(rest) {
  let list = false
  for (let i = 0; i < rest.length; i++) {
    const x = rest[i]
    if (x === '-l' || x === '--list') { list = true; continue }
    if ([ '--merged', '--no-merged', '--column', '--no-column', '-i', '--ignore-case'].includes(x) || /^(-n\d*|--sort=.+|--format=.+|--contains|--no-contains|--points-at|--merged=.+|--no-merged=.+|--contains=.+|--points-at=.+|--color(=.+)?)$/.test(x)) {
      if (['--contains', '--no-contains', '--points-at'].includes(x)) i++
      continue
    }
    if (!x.startsWith('-') && list) continue // a pattern, with --list
    return false
  }
  return true
}

function pickedWorktreeBranches(rest, ctx) {
  if (rest.some(x => x.startsWith('-') && x !== '-D')) return false
  const names = rest.filter(x => !x.startsWith('-'))
  if (!names.length || !names.every(n => WORKTREE_BRANCH.test(n))) return false
  return names.every(n => {
    const out = git(['cherry', 'HEAD', `refs/heads/${n}`], ctx.cwd, { allowFail: true })
    return out !== null && out.split('\n').filter(Boolean).every(l => l.startsWith('- '))
  })
}

// Output streams that are not files: discarding output or writing to the terminal.
function isStreamDevice(p) {
  return /^\/dev\/(null|stdout|stderr|tty|fd\/[0-9]+)$/.test(String(p))
}

function isBulkPath(p) {
  return ['.', './', ':/', '*', ':(top)', '/'].includes(p) || p === '..' || p.startsWith(':/')
}

// An agent attribution line, as Claude Code adds them: an AI co-author trailer, a Claude-Session
// trailer (#76), or a "Generated with Claude Code" line. A person's trailer passes.
export const AI_TRAILER = /^[ \t]*(Co-Authored-By:[^\n]*(@anthropic\.com\b|\bClaude (Code|Fable|Mythos|Opus|Sonnet|Haiku)\b)|Claude-Session:|[^\n]*Generated with \[?Claude Code\]?)/im

// A commit into a public repository of a run (or one of unknown visibility) must not name a
// private or internal one (lib.mjs disclosureTerms): neither its message nor what it adds, which
// is every tracked change from HEAD (git commit -a or a pathspec may take unstaged ones too).
// Checked before the commit, because a message or a commit, once made, is never rewritten.
function disclosureBlocker(rest, ctx, dirs) {
  const run = activeRun(ctx.cwd, ctx)
  if (!run || !Array.isArray(run.repos)) return ''
  for (const dir of dirs.length ? dirs : [ctx.cwd]) {
    const root = mainRoot(dir)
    const repo = root && run.repos.find(r => (r.primary ? realOf(mainRoot(ctx.cwd) || '') : realOf(r.root)) === realOf(root))
    const terms = repo ? disclosureTerms(run, repo, root) : []
    if (!terms.length) continue
    const hits = []
    const message = disclosedIn(commitTexts(rest, ctx, dir, false).join('\n'), terms)
    if (message.length) hits.push(`- the commit message names ${message.join(', ')}`)
    let file = ''
    for (const line of (git(['-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '--unified=0', 'HEAD'], root, { allowFail: true }) || '').split('\n')) {
      if (line.startsWith('+++ ')) { file = line.slice(4).replace(/^b\//, ''); const n = disclosedIn(file, terms); if (n.length) hits.push(`- the file name ${file} names ${n.join(', ')}`); continue }
      if (!line.startsWith('+')) continue
      const n = disclosedIn(line.slice(1), terms)
      if (n.length) hits.push(`- ${file}: \`${line.slice(1).trim().slice(0, 120)}\` names ${n.join(', ')}`)
    }
    if (hits.length) return `repository "${repo.id}" is ${repo.visibility}, and this commit would name another repository of the run that is not:\n${[...new Set(hits)].slice(0, 10).join('\n')}\nWrite it without them (describe what the code does in general terms), then commit again`
  }
  return ''
}

// The texts a commit's message may come from: -m values, -F files, and heredoc bodies (the lexer
// skips them). With whole, the entire command line instead of the heredoc bodies; without it, paths
// on the command line (a -F file in the scratch directory) are not part of the message.
function commitTexts(rest, ctx, dir = ctx.cwd, whole = true) {
  const texts = whole ? [ctx.command] : heredocBodies(ctx.command)
  for (let k = 0; k < rest.length; k++) {
    const x = rest[k]
    // Each -m value is its own paragraph of the message, so it can be a trailer by itself.
    if ((x === '-m' || x === '--message') && rest[k + 1] !== undefined) texts.push(rest[k + 1])
    else if (x.startsWith('--message=')) texts.push(x.slice(10))
    else if (/^-m./.test(x)) texts.push(x.slice(2))
    let file = null
    if (x === '-F' || x === '--file') file = rest[k + 1]
    else if (x.startsWith('--file=')) file = x.slice(7)
    else if (/^-F./.test(x)) file = x.slice(2)
    if (file && file !== '-') {
      const p = resolvePath(dir, file)
      if (existsSync(p) && statSync(p).isFile() && statSync(p).size < 1024 * 1024) texts.push(readFileSync(p, 'utf8'))
    }
  }
  return texts
}

function heredocBodies(command) {
  const out = []
  for (const m of String(command).matchAll(/<<-?[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1[^\n]*\n([\s\S]*?)\n[ \t]*\2[ \t]*(?=\n|\)|$)/g)) out.push(m[3])
  return out
}

// Agents' commits carry no AI co-author trailer unless the user's configuration allows it:
// prompts alone did not stop it in real runs. The raw command is checked because the lexer
// skips heredoc bodies, and a message file given with -F is read.
function coAuthorBlocker(rest, ctx, dir = ctx.cwd) {
  const texts = commitTexts(rest, ctx, dir)
  if (!texts.some(t => AI_TRAILER.test(t))) return ''
  const root = mainRoot(ctx.cwd)
  if (root && loadConfig(root).config.allowCoAuthorTrailer === true) return ''
  return 'the commit message has an agent attribution line (Co-Authored-By, Claude-Session or "Generated with Claude Code"). Commit again without it, whatever a session reminder asks; the user\'s configuration does not allow it (allowCoAuthorTrailer)'
}

// Amending is refused, except to remove an attribution line from the run's newest commit (#76): the
// commit on HEAD has one, nothing is staged (so only the message changes), it is on the run branch,
// no remote branch contains it, and the new message has none.
function amendBlocker(rest, ctx, cwd = ctx.cwd) {
  const refuse = 'amending commits is not allowed, except to remove an agent attribution line from the newest, unpushed commit on the run branch with nothing staged'
  if (ctx.readOnly) return refuse
  const run = activeRun(ctx.cwd, ctx)
  const branch = git(['symbolic-ref', '--short', '-q', 'HEAD'], cwd, { allowFail: true })
  if (!run || !branch || (branch !== run.repo.runBranch && !WORKTREE_BRANCH.test(branch))) return refuse
  const message = git(['log', '-1', '--format=%B'], cwd, { allowFail: true }) || ''
  if (!AI_TRAILER.test(message)) return refuse
  if (git(['diff', '--cached', '--quiet'], cwd, { allowFail: true }) === null) return refuse
  if ((git(['branch', '-r', '--contains', 'HEAD'], cwd, { allowFail: true }) || '').trim()) return refuse
  if (rest.includes('--no-edit') || !rest.some(x => x === '-m' || x === '--message' || x.startsWith('--message=') || /^-m./.test(x) || x === '-F' || x === '--file' || x.startsWith('--file=') || /^-F./.test(x))) return refuse
  if (rest.some(x => x === '-a' || x === '--all' || /^-[a-zA-Z]*a/.test(x) && !x.startsWith('--'))) return refuse
  return coAuthorBlocker(rest, ctx, cwd)
}

// Commits never land on the user's base or default branch.
function commitBlocker(cwd, ctx) {
  const branch = git(['symbolic-ref', '--short', '-q', 'HEAD'], cwd, { allowFail: true })
  if (!branch) return 'HEAD is detached'
  const run = activeRun(ctx.cwd, ctx)
  // In another repository of the run, only that repository's run branch: no worktree lanes there.
  const part = participantAt(cwd, ctx)
  if (part) return branch === part.runBranch ? '' : `commits in repository "${part.id}" go only on its run branch ${part.runBranch}, not on ${branch}`
  if (run && run.repo.runBranch === branch) return ''
  if (WORKTREE_BRANCH.test(branch)) return ''
  const protectedBranches = new Set(PROTECTED_BRANCHES)
  if (run && run.repo.baseBranch) protectedBranches.add(run.repo.baseBranch)
  if (protectedBranches.has(branch)) return `areteloop agents do not commit on ${branch}`
  return ''
}

// ---------------------------------------------------------------------------
// Publishing: only the shipper, only in pr mode, only the run branch, only after a PASS
// that no later code change has invalidated.
// ---------------------------------------------------------------------------

function publishBlocker(ctx, words, globals) {
  if (ctx.role !== 'shipper') return `only the shipper may push or open pull requests, not the ${ctx.role}`
  if (globals && globals.length) return 'publishing with git global options is not allowed'
  const run = activeRun(ctx.cwd, ctx)
  if (!run) return 'no active areteloop run'
  if (run.mode !== 'pr') return `run ${run.runId} is in ${run.mode} mode; publishing needs --mode pr`
  const verdict = passVerdict(ctx.cwd, run)
  if (verdict) return verdict
  if (words[0] === 'git') {
    const branch = run.repo.runBranch
    const rest = words.slice(2).filter(x => x !== '-u' && x !== '--set-upstream')
    if (rest.length !== 2 || rest[0] !== 'origin' || (rest[1] !== branch && rest[1] !== `refs/heads/${branch}`)) {
      return `push exactly the run branch: git push -u origin ${branch}`
    }
  }
  return ''
}

function passVerdict(cwd, run) {
  const root = mainRoot(cwd)
  const events = readJSONL(join(runDir(root, run.runId), 'events.jsonl'))
  let lastJudge = -1
  let lastChange = -1
  events.forEach((e, idx) => {
    if (e.role === 'judge') lastJudge = idx
    if (e.role === 'builder' || e.role === 'simplifier') lastChange = idx
  })
  if (lastJudge < 0 || events[lastJudge].output.verdict !== 'PASS') return 'the latest judge verdict is not PASS'
  if (lastChange > lastJudge) return 'code changed after the last PASS verdict'
  return ''
}

// ---------------------------------------------------------------------------
// gh: a short allowlist
// ---------------------------------------------------------------------------

function checkGh(a, ctx) {
  let k = 0
  let repoFlag = false
  while (k < a.length && a[k].startsWith('-')) {
    if (['-R', '--repo', '--hostname'].includes(a[k])) { repoFlag = true; k += 2; continue }
    if (a[k] === '--version' || a[k] === '--help') return ''
    if (/^--(repo|hostname)=/.test(a[k])) { repoFlag = true; k++; continue }
    k++
  }
  const [group, action] = [a[k], a[k + 1]]
  const rest = a.slice(k + 2)
  if (group === 'version' || (group === 'auth' && action === 'status')) return ''
  if (group === 'pr' && ['view', 'list', 'status', 'diff', 'checks'].includes(action)) return ''
  if (group === 'repo' && action === 'view') return ''
  if (group === 'pr' && (action === 'create' || action === 'new')) {
    if (repoFlag) return 'opening pull requests in another repository is not allowed'
    const why = publishBlocker(ctx, ['gh', 'pr', 'create', ...rest], [])
    if (why) return why
    if (!rest.some(x => x === '--draft' || x === '-d')) return 'pull requests must be opened as drafts (--draft)'
    const run = activeRun(ctx.cwd, ctx)
    const head = valueOf(rest, '--head', '-H')
    if (head !== undefined && head !== run.repo.runBranch) return `the pull request head must be ${run.repo.runBranch}`
    if (rest.includes('--web') || rest.includes('-w')) return 'opening a browser is not allowed'
    return ''
  }
  return `gh ${[group, action].filter(Boolean).join(' ')} is not allowed for areteloop agents`
}

function valueOf(args, ...names) {
  for (let k = 0; k < args.length; k++) {
    for (const n of names) {
      if (args[k] === n) return args[k + 1]
      if (args[k].startsWith(n + '=')) return args[k].slice(n.length + 1)
    }
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Read-only roles may write in the run's scratch directory, and nowhere else (issue #58): a judge
// observing the product needs scripts and screenshots, which used to land in /tmp or in ignored
// project directories it then could not clean up.
function scratchDir(ctx) {
  return scratchOf(activeRun(ctx.cwd, ctx))
}

function inScratch(path, ctx) {
  return isInside(path, scratchDir(ctx), ctx.cwd)
}

function scratchHint(ctx) {
  const dir = scratchDir(ctx)
  return dir ? `; write only inside the run's scratch directory ${dir}` : ''
}

// Every file the command writes or removes is inside the scratch directory: for cp, install and
// rsync the destination (the last path), which may copy from anywhere; for the others every path.
function writesOnlyScratch(prog, args, ctx) {
  if (!scratchDir(ctx) || args.some(a => a.dynamic)) return false
  const paths = args.map(a => a.text).filter(t => t && !t.startsWith('-'))
  if (!paths.length) return false
  const written = ['cp', 'install', 'rsync'].includes(prog) ? paths.slice(-1) : paths
  return written.every(p => inScratch(p, ctx))
}

// A read-only role may clone this repository into the run's scratch directory, so "works from a
// fresh clone" can be a check the tester runs (#75): a local source only, and only options that read.
function cloneIntoScratch(rest, ctx) {
  const SAFE = new Set(['-q', '--quiet', '--no-hardlinks', '--local', '-l', '--no-local', '--single-branch', '--no-tags', '--shared', '-s'])
  const VALUED = new Set(['--depth', '--branch', '-b'])
  const args = []
  for (let i = 0; i < rest.length; i++) {
    const x = rest[i]
    if (SAFE.has(x)) continue
    if (VALUED.has(x)) { if (rest[i + 1] === undefined || rest[i + 1].startsWith('-')) return false; i++; continue }
    if (/^--(depth|branch)=/.test(x)) continue
    if (x.startsWith('-')) return false
    args.push(x)
  }
  if (args.length !== 2) return false
  const root = mainRoot(ctx.cwd)
  const source = resolvePath(ctx.cwd, args[0].replace(/^file:\/\//, ''))
  return !!root && (source === root || source === resolvePath(root)) && inScratch(args[1], ctx)
}

// A read-only role that changed the working tree by running a project command undoes it itself
// (#72: a judge's command rewrote two tracked pictures after its PASS, and ship failed). It may
// restore tracked files it names one by one, each one currently modified, to their committed or
// staged state; and move new untracked files into the scratch directory. Nothing in bulk, nothing else.
function restoresChangedFiles(sub, rest, ctx, dirs = []) {
  let paths
  if (sub === 'checkout') {
    if (rest.indexOf('--') !== 0) return false
    paths = rest.slice(1)
  } else {
    if (rest.some(x => x.startsWith('-') && !['--', '-W', '--worktree'].includes(x))) return false
    paths = rest.filter(x => !x.startsWith('-'))
  }
  if (!paths.length || paths.some(p => isBulkPath(p) || /[*?[\]]/.test(p))) return false
  // Where git runs: the agent's directory, or the one writable repository git -C names.
  const targets = ctx.unknownDir ? [] : gitTargets(dirs, ctx)
  if (targets.length !== 1 || targets[0] === null) return false
  const at = targets[0]
  const root = mainRoot(existingAncestor(at))
  if (!root) return false
  const changed = new Set((git(['diff', '--name-only', 'HEAD'], root, { allowFail: true }) || '').split('\n').filter(Boolean))
  return paths.every(p => changed.has(relativeTo(root, resolvePath(at, p))))
}

function movesNewFilesToScratch(args, ctx) {
  if (!scratchDir(ctx) || args.some(a => a.dynamic)) return false
  const paths = args.map(a => a.text).filter(t => t && !t.startsWith('-'))
  if (paths.length < 2 || !inScratch(paths[paths.length - 1], ctx)) return false
  if (!mainRoot(ctx.cwd)) return false
  const roots = writableRoots(ctx)
  return paths.slice(0, -1).every(p => {
    // A new file in the run's repository, or in another writable repository of the run.
    const full = resolvePath(ctx.cwd, p)
    const root = mainRoot(existingAncestor(dirname(full)))
    if (!root || !roots.includes(realOf(root))) return false
    const status = git(['status', '--porcelain', '--untracked-files=all', '--', full], root, { allowFail: true }) || ''
    const lines = status.split('\n').filter(Boolean)
    return lines.length > 0 && lines.every(l => l.startsWith('?? '))
  })
}

function relativeTo(root, abs) {
  return abs.startsWith(root + '/') ? abs.slice(root.length + 1) : abs
}

// A loop (until/while) that waits on `pgrep -f <pattern>`, `pkill -f <pattern>` or `ps ... | grep
// <pattern>` with a plain pattern never ends: the Bash tool runs it as `zsh -c '<the whole command>'`,
// whose command line contains the pattern too (#70: two roles hung on this in one milestone).
// Returns the offending part, or ''.
export function selfMatchingWait(command) {
  const c = String(command || '')
  if (!/\b(until|while)\b/.test(c)) return ''
  const quoted = '(?:"([^"]*)"|\'([^\']*)\'|([^\\s;|&)]+))'
  const pg = new RegExp(`\\b(pgrep|pkill)((?:\\s+-[A-Za-z0-9]+)*)\\s+${quoted}`, 'g')
  let m
  while ((m = pg.exec(c))) {
    const flags = m[2] || ''
    if (!/f/.test(flags.replace(/-/g, '')) || /x/.test(flags.replace(/-/g, ''))) continue
    const pattern = m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4] : m[5]
    if (pattern && !/\[/.test(pattern)) return m[0].trim()
  }
  const ps = new RegExp(`\\bps\\b[^|;]*\\|\\s*grep((?:\\s+-[A-Za-z]+)*)\\s+${quoted}`, 'g')
  while ((m = ps.exec(c))) {
    const pattern = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4]
    if (pattern && !/\[/.test(pattern) && !/v/.test(m[1] || '')) return m[0].trim()
  }
  return ''
}

// areteloop's configuration decides what agents may do (attribution, other repositories and
// write access to them), so no agent may change it, and its local file shows in no diff.
function touchesConfig(p) {
  return /(^|\/)areteloop(\.local)?\.json$/.test(String(p))
}

// Programs that only read the files they name. Shells, eval and env -S are checked again inside.
const CONFIG_READERS = new Set(['cat', 'head', 'tail', 'less', 'more', 'grep', 'egrep', 'fgrep', 'rg', 'wc', 'diff', 'cmp', 'jq', 'ls', 'stat', 'file', 'shasum', 'sha1sum', 'sha256sum', 'md5', 'md5sum', 'test', '[', 'echo', 'printf', 'realpath', 'readlink', 'basename', 'dirname', 'for', 'select'])

// Reading the configuration is harmless (a reviewer may well cat it); writing it is not. A command
// that names it is refused unless its program only reads, and a redirection into it always is.
function writesConfig(seg) {
  if (seg.redirs.some(r => ['>', '>>', '>|', '&>', '<>'].includes(r.op) && touchesConfig(r.target))) return true
  if (!seg.words.some(w => touchesConfig(w.text))) return false
  const cmd = resolve(seg.words)
  if (!cmd || cmd.split || CONFIG_READERS.has(cmd.prog) || cmd.prog === 'eval') return false
  const a = cmd.args.map(x => x.text)
  if (SHELLS.has(cmd.prog) && a.some(x => /^-[a-z]*c[a-z]*$/.test(x))) return false
  if (cmd.prog === 'git') {
    const { sub } = parseGit(cmd.args)
    return !(GIT_READ.has(sub) && !a.some(x => x.startsWith('--output')))
  }
  return true
}

function touchesState(p) {
  return /(^|\/)\.git\/areteloop(\/|$)|(^|\/)areteloop\/(runs|current)(\/|$)/.test(String(p))
}

function activeRun(cwd, ctx) {
  if (ctx.run !== undefined) return ctx.run
  ctx.run = null
  const root = mainRoot(cwd)
  if (!root) return null
  const id = readCurrent(root)
  if (!id) return null
  ctx.run = readJSON(join(runDir(root, id), 'run.json'))
  return ctx.run
}

// A builder, simplifier or judge running a whole slow suite repeats what the tester runs right
// after (issue #37). A check is slow when its plan says so, when it is an end-to-end check, or when
// the tester measured it at a minute or more in this run. Only the exact command is refused, so a
// narrower run of the same suite stays possible.
// The slow checks a command runs, each marked as a build or not. A check is a build when any plan
// in this run gave its command kind build: planners label the same build `build` in one milestone
// and `e2e` in the next (seen in real iOS and Android runs), and the earlier label is the one the
// workflow keeps for a carried check.
function slowChecks(command, cwd, ctx) {
  const run = activeRun(cwd, ctx)
  if (!run) return []
  if (!String(command || '').trim()) return []
  const events = readJSONL(join(runDir(mainRoot(cwd), run.runId), 'events.jsonl'))
  const planned = []
  for (const e of events) {
    const o = e.output || {}
    const checks = e.role === 'planner' ? o.checks : e.role === 'scoper' && o.plan ? o.plan.checks : null
    for (const c of Array.isArray(checks) ? checks : []) if (c && typeof c.command === 'string') planned.push(c)
  }
  const builds = planned.filter(c => c.kind === 'build').map(c => c.command)
  const isBuild = cmd => builds.some(b => sameCheck(b, cmd))
  const found = new Map()
  const add = c => { if (!found.has(c.command)) found.set(c.command, { name: c.name, build: isBuild(c.command) }) }
  for (const c of planned) if ((c.slow === true || c.kind === 'e2e') && runsCheck(command, c.command)) add(c)
  for (const e of events) {
    if (e.role !== 'tester' || !Array.isArray((e.output || {}).checks)) continue
    for (const c of e.output.checks) if (c && typeof c.command === 'string' && Number.isInteger(c.durationSeconds) && c.durationSeconds >= SLOW_SECONDS && runsCheck(command, c.command)) add(c)
  }
  return [...found.values()]
}

// Two check commands that run the same thing.
function sameCheck(a, b) {
  return runsCheck(a, b) && runsCheck(b, a)
}

// Every agent starts in the session's working directory, and a `cd` in the session carries over to
// every agent started after it (docs/RESEARCH.md). One started anywhere but where the run started
// works in the wrong place: inside a scratch clone, a check's `git clone .` copies the clone and a
// builder's commit lands in it; in a subdirectory, checks run from there (#106). prepare records
// where each attempt starts (run.json startDir); an agent's command that starts elsewhere, other
// than in a parallel lane's worktree, is refused with the way back. A run without startDir (from an
// older plugin) is not checked until its next attempt records one.
function movedShell(cwd) {
  const here = realOf(cwd)
  const root = mainRoot(cwd)
  const id = root && readCurrent(root)
  const run = id ? readJSON(join(runDir(root, id), 'run.json')) : null
  if (run) {
    if (typeof run.startDir !== 'string' || here === run.startDir || inLane(here)) return ''
    return movedReason(here, run.startDir)
  }
  // From inside a clone the run cannot be found: the clone is a repository of its own. It is under
  // the run's scratch directory, <repository>/.claude/scratch/areteloop-<run id>.
  const m = /^(.*)\/\.claude\/scratch\/areteloop-([^/]+)(\/|$)/.exec(here)
  if (!m || !SAFE_ID_RE.test(m[2]) || readCurrent(m[1]) !== m[2]) return ''
  const owner = readJSON(join(runDir(m[1], m[2]), 'run.json'))
  return owner ? movedReason(here, typeof owner.startDir === 'string' ? owner.startDir : m[1]) : ''
}

function movedReason(here, start) {
  return `the session's working directory moved: agents start in it, and this command would start in ${here} instead of ${start}, where this areteloop run started. Nothing runs correctly from here: report this as your blocker, with this reason. The user runs \`cd ${start}\` in the session that started the run, then /areteloop:resume.`
}

// A builder in a parallel lane works in .claude/worktrees/<name>.
function inLane(cwd) {
  return /(^|\/)\.claude\/worktrees\/[^/]+/.test(resolvePath(String(cwd || '')))
}

// Whether a shell command runs a check's command as written: the check's segments, each without
// wrappers such as `time` or `env`, appear in order among the command's own. So
// `time npm run e2e; echo $?` and `npm run e2e 2>&1 | tail` run `npm run e2e`, while a narrower
// `npm run e2e -- login.spec.ts` does not. A command that cannot be parsed matches nothing here;
// the rest of the guard refuses it.
export function runsCheck(command, check) {
  const want = segmentTexts(check)
  const have = segmentTexts(command)
  if (!want || !have || !want.length || want.length > have.length) return false
  for (let i = 0; i + want.length <= have.length; i++) {
    if (want.every((w, k) => have[i + k] === w)) return true
  }
  return false
}

function segmentTexts(command, depth = 0) {
  let segs
  try { segs = lex(String(command || '')) } catch { return null }
  const out = []
  for (const seg of segs) {
    const r = resolve(seg.words)
    if (!r) continue
    const a = r.args.map(x => x.text)
    // `sh -c "..."` runs its argument: compare what it runs.
    const ci = SHELLS.has(r.prog) ? a.findIndex(x => /^-[a-z]*c[a-z]*$/.test(x)) : -1
    if (ci >= 0 && a[ci + 1] !== undefined && depth < MAX_DEPTH) {
      const inner = segmentTexts(a[ci + 1], depth + 1)
      if (inner) { out.push(...inner); continue }
    }
    out.push([r.progWord.text].concat(a).join(' '))
  }
  return out
}

export function deny(reason) {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }
}
