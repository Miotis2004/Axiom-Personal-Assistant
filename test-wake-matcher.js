// Deterministic proof of the wake-phrase matcher logic (no microphone needed).
// The regex is read straight from the live source (src/hooks/useDesktopVoice.js)
// using only string operations, so this test can never drift from the real code
// and avoids re-typing the (easily mangled) regex literal.
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, 'src', 'hooks', 'useDesktopVoice.js');
const srcText = fs.readFileSync(SRC, 'utf8');

// Grab the line "const wake = /.../i.exec(spoken);" and slice out the literal.
const wakeLine = srcText.split('\n').find((l) => l.indexOf('const wake =') !== -1);
if (!wakeLine) { console.error('DRIFT: could not find "const wake =" in source.'); process.exit(2); }
const eqPos = wakeLine.indexOf('=');
const execPos = wakeLine.indexOf('.exec');
const regexLiteral = wakeLine.slice(eqPos + 1, execPos).trim(); // e.g. /^(?:hey...]*\/i
const LIVE_RE = eval(regexLiteral); // our own source's regex literal; safe here
console.log('Wake regex read from source:', LIVE_RE.source, '(flags:' + LIVE_RE.flags + ')');

// Faithful re-implementation of the onResult handler (lines 276-290).
// `windowOpen` stands in for wakeTimeout.current being active (the 5s command
// window opened after a bare wake word).
function onResult(spoken, windowOpen = false) {
  const s = spoken.trim();
  const wake = LIVE_RE.exec(s);
  if (!wake && !windowOpen) return { action: 'ignore' };
  const input = wake ? s.slice(wake[0].length).trim() : s;
  if (!input) return { action: 'openWindow' };   // setStatus('listening') + 5s timer
  return { action: 'dispatch', input };           // command.current(input)
}

let pass = 0, fail = 0;
function eq(name, got, want) {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + '\n       got  ' + g + '\n       want ' + w); }
}

console.log('\nWake matcher unit test (regex sourced from live code):');

// Check 1: "Jenna, briefing" runs once (wake stripped, command dispatched)
eq('C1 "Jenna, briefing"',        onResult('Jenna, briefing'),     { action: 'dispatch', input: 'briefing' });
eq('C1 "Jenna briefing"',         onResult('Jenna briefing'),      { action: 'dispatch', input: 'briefing' });
eq('C1 "JENNA, BRIEFING" case',   onResult('JENNA, BRIEFING'),     { action: 'dispatch', input: 'BRIEFING' });
eq('C1 "jenna: briefing"',        onResult('jenna: briefing'),     { action: 'dispatch', input: 'briefing' });
eq('C1 "Jenna! briefing"',        onResult('Jenna! briefing'),     { action: 'dispatch', input: 'briefing' });

// Check 2: "Hey Jenna" opens the window; a later command dispatches
eq('C2a "Hey Jenna" window',      onResult('Hey Jenna'),           { action: 'openWindow' });
eq('C2a "Hey Jenna," window',     onResult('Hey Jenna,'),          { action: 'openWindow' });
eq('C2b window+briefing',         onResult('briefing', true),      { action: 'dispatch', input: 'briefing' });
eq('C2 "Hey Jenna, briefing"',    onResult('Hey Jenna, briefing'), { action: 'dispatch', input: 'briefing' });

// Check 3: "Hey Axiom" aliases still work
eq('C3 "Hey Axiom, briefing"',    onResult('Hey Axiom, briefing'), { action: 'dispatch', input: 'briefing' });
eq('C3 "Axiom, briefing"',        onResult('Axiom, briefing'),     { action: 'dispatch', input: 'briefing' });
eq('C3 "Hey Axiom" window',       onResult('Hey Axiom'),           { action: 'openWindow' });
eq('C3 "AXIOM briefing"',         onResult('AXIOM briefing'),      { action: 'dispatch', input: 'briefing' });

// Check 4 / 5: mid-sentence or embedded name must NOT activate
eq('C4 mid-sentence Jenna',       onResult('I was talking to Jenna yesterday'), { action: 'ignore' });
eq('C4 "My name is Jenna"',       onResult('My name is Jenna'),    { action: 'ignore' });
eq('C4 "Jennifer is here"',       onResult('Jennifer is here'),    { action: 'ignore' }); // whole-word guard
eq('C4 "axiomatically speaking"', onResult('axiomatically speaking'), { action: 'ignore' });
eq('C4 "what is jenna"',          onResult('what is jenna'),       { action: 'ignore' });

// "Jenna" alone opens the command window (no dispatch)
eq('Jenna alone window',          onResult('Jenna'),               { action: 'openWindow' });
eq('Jenna! alone window',         onResult('Jenna!'),              { action: 'openWindow' });

// Without an open window a stray command is ignored (no false dispatch)
eq('stray briefing no window',    onResult('briefing', false),     { action: 'ignore' });

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);