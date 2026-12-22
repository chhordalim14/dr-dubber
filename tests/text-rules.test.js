// Text rules from backend/lib/text-rules.js. Each case is a bug that reached a real series.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { FOREIGN_SCRIPT_RE, KHMER_CHAR_RE, hasForeignText, isSpeakableKhmer, forKhmerVoice, stripForeignScript, collapseRepeatedPartSuffix, buildTtsArgv } = require('../backend/lib/text-rules');

describe('foreign script in Khmer lines', () => {
    test('flags an Arabic word Gemini slipped into a Khmer line, and strips only that word', () => {
        const line = 'នាងតូចមិនព្រមទេ នាងចង់បាន صحن ធំជាងនេះ';
        assert.ok(FOREIGN_SCRIPT_RE.test(line));
        assert.equal(stripForeignScript(line), 'នាងតូចមិនព្រមទេ នាងចង់បាន ធំជាងនេះ');
    });
    test('flags Chinese left untranslated', () => {
        assert.ok(FOREIGN_SCRIPT_RE.test('យ៉ាងម៉េចដែរ? 你好'));
        assert.equal(stripForeignScript('យ៉ាងម៉េចដែរ? 你好'), 'យ៉ាងម៉េចដែរ?');
    });
    test('flags a Vietnamese word and a leaked chat role, and strips only those', () => {
        // Dub Whole Series, 2026-10: 老婆嫌我没出息，丈母娘骂我没钱。
        const line = 'អ្នកក្នុងមន្ទីរពេទ្យថាខ្ញុំស្លូតបូត ស្មោះត្រង់។ ប្រពន្ធ chê ខ្ញុំអត់បានការ ម៉ែuser ជេរថាខ្ញុំអត់លុយ។';
        assert.ok(hasForeignText(line));
        assert.equal(stripForeignScript(line), 'អ្នកក្នុងមន្ទីរពេទ្យថាខ្ញុំស្លូតបូត ស្មោះត្រង់។ ប្រពន្ធ ខ្ញុំអត់បានការ ម៉ែ ជេរថាខ្ញុំអត់លុយ។');
        assert.ok(hasForeignText('គាត់ថា người ល្អ'));
        assert.ok(hasForeignText('ម៉ែmodel ទៅណា'));
    });
    test('leaves normal Khmer, Khmer digits and Latin (names, "OK") alone', () => {
        for (const ok of ['លីនកុងសឺ ពួកយើងសម្រេចតាមហ្នឹងចុះ។', 'OK! ទៅចុះ។', 'ឆ្នាំ១៩៩២', 'CEO លី', 'ទិញ iPhone ថ្មី', 'ok ចុះ', 'វា 2×3']) {
            assert.equal(hasForeignText(ok), false, ok);
        }
        for (const ok of ['លីនកុងសឺ ពួកយើងសម្រេចតាមហ្នឹងចុះ។', 'OK! ទៅចុះ។', 'ឆ្នាំ១៩៩២', 'CEO លី']) {
            assert.equal(FOREIGN_SCRIPT_RE.test(ok), false, ok);
            assert.ok(KHMER_CHAR_RE.test(ok));
        }
    });
});

describe('shortened lines a Khmer voice can read', () => {
    test('turns away a line Gemini shortened into Thai (Edge gives no audio for it)', () => {
        // Dub Whole Series, 2026-12-21: 够了！ shortened to "พอ!", voiced 30 times, never said.
        assert.equal(isSpeakableKhmer('พอ!'), false);
        assert.equal(isSpeakableKhmer('គ្រប់ហើយ! พอ'), false);
        assert.equal(isSpeakableKhmer('够了！'), false);
        assert.equal(isSpeakableKhmer('!'), false);
        assert.equal(isSpeakableKhmer(''), false);
    });
    test('keeps Khmer, with names and "OK" in Latin', () => {
        for (const ok of ['គ្រប់ហើយ!', 'ទៅ!', 'OK! ទៅចុះ។', 'CEO លី']) assert.equal(isSpeakableKhmer(ok), true, ok);
    });
});

describe('a line as the Khmer voice gets it', () => {
    // Measured with km-KH-PisethNeural (2026-12-21): Khmer, Latin and digits are read; a line with
    // none of them gets "No audio was received" on every try.
    test('a line in another language has nothing the voice can say: translated again, not voiced', () => {
        for (const bad of ['พอ!', '够了！', 'chê', '你好 OK']) assert.equal(forKhmerVoice(bad).readable, false, bad);
    });
    test('a stray foreign word is dropped, the Khmer is kept', () => {
        assert.deepEqual(forKhmerVoice('ទៅ 你好'), { text: 'ទៅ', changed: true, readable: true });
        assert.deepEqual(forKhmerVoice('ម៉ែuser ទៅ'), { text: 'ម៉ែ ទៅ', changed: true, readable: true });
    });
    test('Khmer, "OK" and numbers are voiced as written', () => {
        for (const ok of ['គ្រប់ហើយ!', 'OK!', '100', 'CEO លី', 'ឆ្នាំ១៩៩២']) assert.deepEqual(forKhmerVoice(ok), { text: ok, changed: false, readable: true }, ok);
    });
    test('the page and the server share one rule', () => {
        assert.equal(forKhmerVoice, require('../frontend/js/khmer-script.js').forKhmerVoice);
    });
});

describe('saved SRT names', () => {
    test('keeps different piece numbers - part01_part06 must not overwrite part01_part01', () => {
        assert.equal(collapseRepeatedPartSuffix('S_part01_part06'), 'S_part01_part06');
        assert.notEqual(collapseRepeatedPartSuffix('S_part01_part06'), collapseRepeatedPartSuffix('S_part01_part01'));
    });
    test('still collapses a repeated identical suffix', () => {
        assert.equal(collapseRepeatedPartSuffix('name_part1_part1'), 'name_part1');
        assert.equal(collapseRepeatedPartSuffix('name_part01_part1'), 'name_part01');
        assert.equal(collapseRepeatedPartSuffix('EP01'), 'EP01');
    });
});

describe('tts_generator.py arguments', () => {
    test('values starting with "-" stay attached to their flag (argparse would reject them otherwise)', () => {
        const argv = buildTtsArgv({ script: 'tts.py', text: '- ទៅណា?', voice: 'km-KH-PisethNeural', rate: '-10%', pitch: '-5Hz', volume: '+0%', output: 'o.mp3' });
        assert.deepEqual(argv, ['tts.py', '--text=- ទៅណា?', '--voice=km-KH-PisethNeural', '--rate=-10%', '--pitch=-5Hz', '--volume=+0%', '--output=o.mp3']);
        // No argument may be a bare value that begins with "-".
        assert.ok(argv.slice(1).every((a) => a.startsWith('--') && a.includes('=')));
    });
});
