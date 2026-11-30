// Arabic text for pdfkit: pdfkit draws glyphs exactly as given, it does
// not shape Arabic. So letters are pre-shaped into their joined
// presentation forms with arabic-reshaper (one word at a time — joining
// only ever happens inside a word).
//
// Word order / spaces need care too, and this is where two libraries
// proved unusable, so the ordering is done here by hand:
//  * The `bidi` npm package was tried first and is BROKEN for Arabic in
//    this version: Bidi.from_string(...).run_bidi() computes level 0 for
//    every character (shaped and unshaped alike), so reorder_visually()
//    is a no-op. It is installed (per the brief) but deliberately unused.
//  * pdfkit itself reorders each space-delimited run (it reverses the
//    letters inside a word — correct for one RTL word — but it does NOT
//    reverse the word order, and it moves every space to the front of
//    its run). Feeding pdfkit a whole multi-word line therefore renders
//    the words backwards with the spaces lost. Verified pixel by pixel:
//    "عيادة النور" came out reading "النور عيادة" with the words touching.
//
// The fix: draw word by word. Each token is a single run with no spaces,
// so pdfkit reverses its letters correctly (proven by single-word
// renders), and THIS module decides the order and the gaps:
//   visual order = reverse of the logical token order.
// That is exactly the Unicode bidi result for the content this app
// prints — every token is either all-Arabic, all-digits, or a neutral
// such as "ـ" or "د." — including the number cases: "3 مرات يوميا"
// renders with 3 rightmost, "1 ديسمبر 2026" with 2026 leftmost, as
// Arabic readers expect. It is NOT a general bidi implementation: a
// token mixing Arabic letters and digits (e.g. "500مجم" with no space)
// would not be ordered correctly, and no such token occurs here.
//
// Noto Naskh Arabic also lacks some Latin punctuation (hyphen-minus,
// em/en dash, slash, ASCII parentheses, plus). Those are substituted
// with Arabic glyphs the font does contain, before shaping:
//   - -> U+2010 HYPHEN, — / – -> U+0640 TATWEEL (short stroke),
//   ( ) -> U+FD3E/FD3F ornate Arabic parentheses, / -> U+066B.
const { convertArabic } = require('arabic-reshaper');

const SUBSTITUTIONS = {
  '\u002D': '\u2010',
  '\u2014': '\u0640',
  '\u2013': '\u0640',
  '(': '\uFD3E',
  ')': '\uFD3F',
  '/': '\u066B',
};

function sanitize(s) {
  let out = '';
  for (const ch of s) out += SUBSTITUTIONS[ch] || ch;
  return out;
}

// Reshape ONE word (no spaces) into joined presentation forms.
function shapeWord(word) {
  if (word === null || word === undefined) return '';
  return convertArabic(sanitize(String(word)));
}

// Logical text -> shaped tokens in VISUAL order (left-to-right draw
// order): split on whitespace, shape each token, reverse the list.
function visualTokens(text) {
  if (text === null || text === undefined) return [];
  const tokens = String(text).split(/\s+/).filter(Boolean);
  return tokens.map(shapeWord).reverse();
}

// Logical text -> its words in logical order (for line wrapping).
function logicalWords(text) {
  if (text === null || text === undefined) return [];
  return String(text).split(/\s+/).filter(Boolean);
}

module.exports = { shapeWord, visualTokens, logicalWords, sanitize };
