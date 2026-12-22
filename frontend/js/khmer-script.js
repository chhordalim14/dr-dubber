// What a Khmer voice can read: the one rule for the page (window.KhmerScript, before a line is
// voiced) and the server (backend/lib/text-rules.js: Gemini's answers, /api/generate-audio).
//
// Another script leaked into a Khmer line (e.g. "នាងចង់បាន صحن ធំជាងនេះ": Gemini slipped an
// Arabic word in), or Chinese was left untranslated. Latin is allowed (names, "OK").
// Hebrew/Arabic/Syriac, Cyrillic, Indic, Thai, Lao, Myanmar, kana, CJK, Hangul.
//
// Measured with km-KH-PisethNeural, 2026-12-21: Khmer, Latin ("OK!", "chê") and digits ("100")
// are read; a line with none of them ("พอ!", "你好", "?!") gets "No audio was received" on every
// try. Khmer with a Chinese word in it is read, the Chinese word not said.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.KhmerScript = api;
})(typeof window !== 'undefined' ? window : null, function () {
  const FOREIGN_SCRIPT_CLASS = '\\u0590-\\u08FF\\u0400-\\u04FF\\u0900-\\u0DFF\\u0E00-\\u0EFF\\u1000-\\u109F\\u3040-\\u30FF\\u3400-\\u9FFF\\uF900-\\uFAFF\\uAC00-\\uD7AF';
  const FOREIGN_SCRIPT_RE = new RegExp(`[${FOREIGN_SCRIPT_CLASS}]`);
  const FOREIGN_SCRIPT_RUN_RE = new RegExp(`[${FOREIGN_SCRIPT_CLASS}]+`, 'g');
  const KHMER_CHAR_RE = /[ក-៿]/;
  // What the Khmer voice reads aloud: Khmer (digits included), Latin letters, digits.
  const READABLE_RE = /[ក-៿᧠-᧿A-Za-z0-9À-ɏḀ-ỿ]/;

  // Latin that is not a name or "OK" (both plain ASCII, kept): a word with accented letters (a
  // Vietnamese "chê" for 嫌, or French), or lowercase Latin glued onto Khmer - a leaked chat
  // role such as "ម៉ែuser" where 丈母娘 should have been translated.
  const LATIN_LETTERS = 'A-Za-z\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u024F\\u1E00-\\u1EFF';
  const ACCENTED_LATIN = '\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u024F\\u1E00-\\u1EFF';
  const LEAKED_LATIN_SRC = `[${LATIN_LETTERS}]*[${ACCENTED_LATIN}][${LATIN_LETTERS}]*|(?<=[\\u1780-\\u17FF])[a-z]{2,}|[a-z]{2,}(?=[\\u1780-\\u17FF])`;
  const LEAKED_LATIN_RE = new RegExp(LEAKED_LATIN_SRC);
  const LEAKED_LATIN_RUN_RE = new RegExp(LEAKED_LATIN_SRC, 'g');

  // A Khmer line that carries another language's word (re-translated, else stripped).
  function hasForeignText(text) {
    const t = String(text || '');
    return FOREIGN_SCRIPT_RE.test(t) || LEAKED_LATIN_RE.test(t);
  }

  // Drops the foreign words from a Khmer line (the rest of the line stays).
  function stripForeignScript(text) {
    return String(text || '').replace(FOREIGN_SCRIPT_RUN_RE, ' ').replace(LEAKED_LATIN_RUN_RE, ' ').replace(/\s{2,}/g, ' ').trim();
  }

  // A line Gemini rewrote that a Khmer voice can still read: it has Khmer letters and no other
  // language's word. 2026-12-21: shortening turned 够了！ ("Enough!") into the Thai "พอ!"; Edge
  // answered "No audio was received" for it on every try and Dub Whole Series stopped there.
  function isSpeakableKhmer(text) {
    const t = String(text || '');
    return KHMER_CHAR_RE.test(t) && !hasForeignText(t);
  }

  // A line as the Khmer voice gets it: { text, changed, readable }. Other languages' words are
  // dropped (changed: the line's text should become `text`); readable false = nothing left the
  // voice can say (all Thai / Chinese), or no Khmer left once they are gone ("你好 OK" is not a
  // line "OK"): the line needs translating again, not voicing.
  function forKhmerVoice(text) {
    const t = String(text || '').trim();
    if (!hasForeignText(t)) return { text: t, changed: false, readable: READABLE_RE.test(t) };
    const stripped = stripForeignScript(t);
    return { text: stripped, changed: stripped !== t, readable: KHMER_CHAR_RE.test(stripped) };
  }

  return { FOREIGN_SCRIPT_RE, FOREIGN_SCRIPT_RUN_RE, KHMER_CHAR_RE, hasForeignText, stripForeignScript, isSpeakableKhmer, forKhmerVoice };
});
