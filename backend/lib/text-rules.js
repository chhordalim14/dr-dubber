// Small text rules shared by server.js and its tests.

// What a Khmer voice can read, shared with the page (window.KhmerScript): foreign words in a
// Khmer line, and lines with nothing the voice can say.
const { FOREIGN_SCRIPT_RE, FOREIGN_SCRIPT_RUN_RE, KHMER_CHAR_RE, hasForeignText, stripForeignScript, isSpeakableKhmer, forKhmerVoice } = require('../../frontend/js/khmer-script.js');

// Collapse a repeated identical part suffix (name_part1_part1 -> name_part1). Different numbers
// are kept: "series_part01_part06" is piece 6 of part 1, and must not overwrite piece 1.
function collapseRepeatedPartSuffix(name) {
    return String(name).replace(/([_.\- ](?:part|pt|chunk)\s*0*(\d+))(?:[_.\- ](?:part|pt|chunk)\s*0*\2)+$/i, '$1');
}

// tts_generator.py arguments. `--flag=value` form: argparse rejects a separate value that
// starts with '-' (a rate of "-10%", or a line of dialogue like "- Hello").
function buildTtsArgv({ script, text, voice, rate, pitch, volume, output }) {
    return [script, `--text=${text}`, `--voice=${voice}`, `--rate=${rate}`, `--pitch=${pitch}`, `--volume=${volume}`, `--output=${output}`];
}

module.exports = { FOREIGN_SCRIPT_RE, FOREIGN_SCRIPT_RUN_RE, KHMER_CHAR_RE, hasForeignText, isSpeakableKhmer, forKhmerVoice, stripForeignScript, collapseRepeatedPartSuffix, buildTtsArgv };
